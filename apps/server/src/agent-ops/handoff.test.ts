import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { AgentTaskService } from "./tasks";
import { GoalService } from "./goals";
import { AgentOpsStore } from "./store";
import { AgentRegistry } from "./agents";
import { QuotaLedger } from "./quota-ledger";
import { LockManager } from "./locks";
import { ResourceDispatcher } from "./resources";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import type { ExecutorAdapter, ExecutorRunContext } from "./executors";
import { quotaView } from "./advanced-executors";
import { AdvancedDispatch } from "./advanced-transports";
import { buildContinuationPrompt, handoffCardView, handoffStatus } from "./handoff";
import { preparedTaskSpec } from "../routes/advanced-dispatch";
import { codexAgentExecArgs } from "../services/codex-cli";
import { claudeAgentArgs, parseClaudeEffortLevels } from "../services/claude-code-cli";

async function harness(options: { fail?: boolean; holdRun?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "handoff-")), store = new AgentOpsStore(join(dir, "data")), work = join(dir, "work");
  await mkdir(work);
  const mode = async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "owner_busy", by: "test", setAt: new Date().toISOString() } });
  const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 7) });
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const calls: ExecutorRunContext[] = [];
  const adapter = (id: string, order: number): ExecutorAdapter => ({ id, label: id,
    profile: { kinds: ["code_edit", "analysis"], quality: "high", editsFiles: true, shell: true, pause: "none", costTier: "subscription", order, maxContextTokens: 200_000 },
    probe: async () => ({ installed: true, authenticated: true, source: "test", checkedAt: new Date().toISOString() }),
    resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
    run: vi.fn(async ctx => {
      calls.push(ctx);
      ctx.onSession?.(`session-${id}-${calls.length}`, ctx.model);
      if (options.holdRun) await gate;
      await writeFile(join(ctx.workdir!, "result.txt"), `${id}:${ctx.model}:${ctx.effort}`);
      return options.fail ? { ok: false, failureClass: "process" as const, message: "сбой процесса", externalEffects: "none" as const } : { ok: true, message: "done", model: ctx.model, sessionId: `session-${id}-${calls.length}` };
    }) });
  const codex = adapter("codex_cli", 1), claude = adapter("claude_code", 2), local = adapter("local_route", 0);
  local.profile.costTier = "local";
  const dispatcher = new ResourceDispatcher({ mode, ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }),
    telemetry: async () => ({ gpu: { name: "controlled", totalMiB: 16384, usedMiB: 0, freeMiB: 16384, utilizationPercent: 0 }, memory: { totalMiB: 65536, usedMiB: 1000, freeMiB: 64536 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
  const ledger = new QuotaLedger();
  const service = new AgentTaskService({ store, registry, ledger, locks: new LockManager(), dispatcher, adapters: [local, codex, claude], mode, apiUrl: "http://127.0.0.1:4317", worktreeRoot: join(dir, "trees"), tickMs: 25 });
  await service.init();
  await service.refreshExecutorProbes(true);
  const models = { codex_cli: [{ id: "default", label: "default", efforts: [], available: true, cliDefault: true }, { id: "gpt-x", label: "GPT X", efforts: ["low", "high"], available: true }, { id: "gpt-off", label: "off", efforts: [], available: false, reason: "снята" }],
    claude_code: [{ id: "sonnet", label: "Sonnet", efforts: ["low", "medium", "high"], available: true }, { id: "opus", label: "Opus", efforts: ["low", "medium", "high"], available: true }] };
  const advanced = new AdvancedDispatch({ store, ledger, adapters: [local, codex, claude], tasks: service,
    transports: (["codex_cli", "claude_code"] as const).map(id => ({ executorId: id, transport: "test", models: async () => models[id] })) });
  const owner = registry.owner("workshop"), agent = registry.mcpClient("chatgpt-test");
  const close = async () => { release(); service.close(); await service.drain(); await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); };
  return { dir, work, store, service, advanced, dispatcher, ledger, owner, agent, codex, claude, local, calls, release: () => release(), close };
}

const spec = (work: string) => ({ ...preparedTaskSpec({ title: "Подключить X", summary: "Нужно подключить X", why: "чтобы было", prompt: "ПРОМПТ v1", doneCriteria: ["есть result.txt"] }), workspace: work,
  checks: [{ type: "file_exists" as const, path: "result.txt" }], criteria: [{ id: "result", description: "есть result.txt", review: "machine" as const, checkIndexes: [0] }] });

describe("D-28 owner dispatch to advanced executors", () => {
  it.each(["done", "cancelled"] as const)("does not reopen a stage of a %s goal, but preserves personal acceptance", async state => {
    const h = await harness();
    try {
      const goals = new GoalService({ store: h.store, tasks: h.service });
      await goals.init();
      const { id: goalId } = await goals.create(h.owner, { title: "Цель для проверки" });
      const { task } = await h.service.submit(h.owner, { ...spec(h.work), goalId });
      const send = () => h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "opus", effort: "high", requestKey: "first-click" });
      await send();
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 5000 });
      const reviewId = task.reviews!.at(-1)!.id;
      const { task: failed } = await h.service.submit(h.owner, { ...spec(h.work), goalId, goal: "Другой этап" });
      failed.state = "failed";
      await goals.close(goalId, h.owner, state);
      expect((await send()).deduplicated).toBe(true);
      await expect(h.service.ownerReview(task.id, h.owner, { reviewId, decision: "rework", note: "Исправить" }))
        .rejects.toMatchObject({ code: "GOAL_CLOSED" });
      expect(task.state).toBe("verified");
      expect(task.ownerReviewHistory ?? []).toHaveLength(0);
      await h.service.ownerReview(task.id, h.owner, { reviewId, decision: "accept" });
      expect(task.ownerReviewHistory?.at(-1)?.decision).toBe("accept");
      await expect(h.service.startDispatch(failed.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "closed-stage" }))
        .rejects.toMatchObject({ code: "DISPATCH_BLOCKED" });
      await expect(h.service.resolve(failed.id, h.owner, "requeue")).rejects.toMatchObject({ code: "GOAL_CLOSED" });
      expect(failed.handoff?.dispatches).toHaveLength(0);
      expect(h.calls).toHaveLength(1);
    } finally { await h.close(); }
  });

  it("does not accept a manual dispatch for a ticket bound to its original client", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      task.callerExecution = { expiresAt: new Date(Date.now() - 1000).toISOString() };
      const request = { executor: "codex_cli", model: "gpt-x", requestKey: "bound-ticket" };
      await expect(h.service.startDispatch(task.id, h.owner, request)).rejects.toMatchObject({ code: "DISPATCH_BLOCKED" });
      expect(task.state).toBe("paused");
      expect(task.handoff?.dispatches).toHaveLength(0);
      expect(h.calls).toHaveLength(0);
    } finally { await h.close(); }
  });

  it("deduplicates simultaneous clicks while the requested workspace is being checked", async () => {
    const h = await harness({ holdRun: true });
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      const workspace = join(h.dir, "other");
      await mkdir(workspace);
      const send = () => h.service.startDispatch(task.id, h.owner, { workspace, executor: "codex_cli", model: "gpt-x", requestKey: "same-click" });
      const results = await Promise.all([send(), send()]);
      expect(new Set(results.map(r => r.dispatch.id)).size).toBe(1);
      expect(results.filter(r => r.deduplicated)).toHaveLength(1);
      expect(task.handoff!.dispatches).toHaveLength(1);
      await vi.waitFor(() => expect(h.calls).toHaveLength(1));
      expect(h.calls[0].workdir).toBe(workspace);
    } finally { await h.close(); }
  });

  it("closing the goal during admission prevents execution and frees the workspace", async () => {
    const h = await harness();
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    try {
      const goals = new GoalService({ store: h.store, tasks: h.service });
      await goals.init();
      const { id: goalId } = await goals.create(h.owner, { title: "Закрытие в ходе допуска" });
      const { task } = await h.service.submit(h.owner, { ...spec(h.work), goalId });
      const acquire = h.dispatcher.acquire.bind(h.dispatcher);
      const admission = vi.spyOn(h.dispatcher, "acquire").mockImplementationOnce(async request => {
        await gate;
        return acquire(request);
      });
      await h.service.startDispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "withdraw-me" });
      await vi.waitFor(() => expect(admission).toHaveBeenCalled());
      await goals.close(goalId, h.owner, "done");
      unblock();
      await h.service.settle();
      expect(task.attempts).toHaveLength(0);
      expect(h.calls).toHaveLength(0);
      expect(task.lockKeys).toHaveLength(0);
      expect(task.state).toBe("cancelled");
      expect(task.reason).toMatch(/цел/i);
      expect(h.dispatcher.list()).toHaveLength(0);
    } finally { unblock(); await h.close(); }
  });

  it("withdrawal while waiting for admission prevents execution and frees the workspace", async () => {
    const h = await harness();
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      const acquire = h.dispatcher.acquire.bind(h.dispatcher);
      const admission = vi.spyOn(h.dispatcher, "acquire").mockImplementationOnce(async request => {
        await gate;
        return acquire(request);
      });
      await h.service.startDispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "withdraw-me" });
      await vi.waitFor(() => expect(admission).toHaveBeenCalled());
      await h.service.withdrawDispatch(task.id, h.owner);
      unblock();
      await h.service.settle();
      expect(task.attempts).toHaveLength(0);
      expect(h.calls).toHaveLength(0);
      expect(task.lockKeys).toHaveLength(0);
      expect(task.state).toBe("paused");
      expect(task.handoff!.dispatches[0].state).toBe("withdrawn");
      expect(h.dispatcher.list()).toHaveLength(0);
      expect(h.service.dispatchPrecheck(task, "codex_cli")).toBeUndefined();
    } finally { unblock(); await h.close(); }
  });

  it("a prepared task waits «Готова к передаче» and no executor runs it by itself", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(task.state).toBe("paused");
      expect(handoffStatus(task).label).toBe("Готова к передаче");
      expect(h.local.run).not.toHaveBeenCalled(); expect(h.codex.run).not.toHaveBeenCalled(); expect(h.claude.run).not.toHaveBeenCalled();
      const card = handoffCardView(task);
      expect(card.title).toBe("Подключить X"); expect(card.why).toBe("чтобы было"); expect(card.benefit).toBeUndefined();
      expect(card.missing).toContain("что это даст");
      expect(h.service.handoffView(task).prompt).toMatchObject({ text: "ПРОМПТ v1", version: 1, generated: false });
    } finally { await h.close(); }
  });

  it("saves one concrete deferred authorization, waits on quota, then starts exactly once at a safe moment", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      h.ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }, { id: "week", label: "неделя", usedPercent: 40 }] });
      const queued = await h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", effort: "low", requestKey: "queue-click-1", mode: "queue", prompt: "Сохранённый промпт" });
      await new Promise(resolve => setTimeout(resolve, 120));
      expect(queued.dispatch).toMatchObject({ state: "scheduled", deferred: true, executor: "codex_cli", model: "gpt-x", effort: "low" });
      expect(task.state).toBe("paused"); expect(task.handoff!.dispatches).toHaveLength(1); expect(h.calls).toHaveLength(0);
      expect(h.service.handoffView(task).status.label).toBe("В очереди");
      const advice = await h.advanced.recommend(task.id, h.owner);
      expect(advice.candidates.some(candidate => candidate.reason.includes("квот") || candidate.available)).toBe(true);
      h.ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 0 }, { id: "week", label: "неделя", usedPercent: 40 }] });
      h.service.kick();
      await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 5000 });
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 5000 });
      expect(task.handoff!.dispatches).toHaveLength(1); expect(task.handoff!.dispatches[0]!.attemptN).toBe(1);
    } finally { await h.close(); }
  });

  it("rechecks the exact queued model and effort before starting", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      const transport = h.advanced.executors.transport("codex_cli")!;
      let liveModels: Array<{ id: string; label: string; efforts: string[]; available: boolean; reason?: string }> = [{ id: "gpt-x", label: "GPT X", efforts: ["low"], available: true }];
      vi.spyOn(transport, "models").mockImplementation(async () => liveModels);
      h.ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }, { id: "week", label: "неделя", usedPercent: 40 }] });
      await h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", effort: "low", requestKey: "queue-model-1", mode: "queue" });
      liveModels = [{ id: "gpt-x", label: "GPT X", efforts: ["low"], available: false, reason: "снята" }];
      h.ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 0 }, { id: "week", label: "неделя", usedPercent: 40 }] });
      h.service.kick();
      await vi.waitFor(() => expect(task.reason).toMatch(/модель gpt-x сейчас недоступна/i), { timeout: 5000 });
      expect(task.handoff!.dispatches[0]!.state).toBe("scheduled");
      expect(task.handoff!.dispatches[0]!.attemptN).toBeUndefined();
      expect(h.calls).toHaveLength(0);
      liveModels = [{ id: "gpt-x", label: "GPT X", efforts: ["low"], available: true }];
      h.service.kick();
      await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 5000 });
    } finally { await h.close(); }
  });

  it("sends exactly the chosen executor, model, effort and prompt version once; the request key deduplicates", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      await expect(h.service.startDispatch(task.id, h.agent, { executor: "claude_code", model: "opus", requestKey: "agent-tries-1" })).rejects.toMatchObject({ code: "OWNER_ONLY" });
      const first = await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "opus", effort: "high", requestKey: "click-0001", prompt: "ПРОМПТ v2 владельца" });
      const again = await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "opus", effort: "high", requestKey: "click-0001" });
      expect(again.deduplicated).toBe(true); expect(again.dispatch.id).toBe(first.dispatch.id);
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 5000 });
      expect(h.claude.run).toHaveBeenCalledTimes(1); expect(h.codex.run).not.toHaveBeenCalled(); expect(h.local.run).not.toHaveBeenCalled();
      expect(h.calls[0]).toMatchObject({ model: "opus", effort: "high" });
      expect(h.calls[0].prompt).toContain("ПРОМПТ v2 владельца");
      const dispatch = task.handoff!.dispatches[0];
      expect(dispatch).toMatchObject({ executor: "claude_code", model: "opus", effort: "high", promptVersion: 2, state: "finished", sessionId: "session-claude_code-1", actualModel: "opus" });
      expect(task.attempts.at(-1)).toMatchObject({ executor: "claude_code", requestedModel: "opus", effort: "high", promptVersion: 2, dispatchId: dispatch.id });
      expect(handoffStatus(task).label).toBe("Выполнена");
      // Owner dispatch never changes the original authenticated submitter’s read access.
      const original = h.service.requireReadable(task.id, h.agent);
      expect(h.service.handoffView(original).result?.summary).toBe("done");
      expect(h.service.handoffView(original).verification?.decision).toBe("accept");
      expect(() => h.service.requireReadable(task.id, {...h.agent, id: "mcp:unrelated-test"})).toThrow();
      expect(handoffStatus({...task, state: "paused", reviews: []}).label).toBe("Требуется доработка");
      const conflict = {...task, state: "paused" as const, handoff: {...task.handoff!, dispatches: [{...dispatch, state: "running" as const}]}};
      expect(handoffStatus(conflict).code).toBe("unknown");
      expect(h.service.dispatchBlocker(conflict)).toContain("Повтор запрещён");
      await expect(h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "click-0002" })).rejects.toMatchObject({ code: "DISPATCH_BLOCKED" });
    } finally { await h.close(); }
  });

  it("changing the model changes what the executor receives; an unknown or unavailable model and a foreign effort never start", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      await expect(h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-unknown", requestKey: "click-a001" })).rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" });
      await expect(h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-off", requestKey: "click-a002" })).rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" });
      await expect(h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", effort: "max", requestKey: "click-a003" })).rejects.toMatchObject({ code: "EFFORT_UNSUPPORTED" });
      await expect(h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "default", effort: "low", requestKey: "click-a004" })).rejects.toMatchObject({ code: "EFFORT_UNSUPPORTED" });
      expect(h.codex.run).not.toHaveBeenCalled();
      await h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", effort: "low", requestKey: "click-a005" });
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 5000 });
      expect(h.calls[0]).toMatchObject({ model: "gpt-x", effort: "low" });
    } finally { await h.close(); }
  });

  it("a failed attempt returns to «Готова к передаче» with the reason: no retry, no other executor; continuation goes to another", async () => {
    const h = await harness({ fail: true });
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      await h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "click-b001" });
      await vi.waitFor(() => expect(task.state, task.reason).toBe("paused"), { timeout: 5000 });
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(h.codex.run).toHaveBeenCalledTimes(1); expect(h.claude.run).not.toHaveBeenCalled(); expect(h.local.run).not.toHaveBeenCalled();
      expect(task.reason).toMatch(/Готова к передаче.*сбой процесса/);
      expect(task.handoff!.dispatches[0]).toMatchObject({ state: "failed", changedFiles: ["result.txt"] });
      expect(handoffStatus(task).label).toBe("Ошибка");
      await h.service.prepareContinuation(task.id, h.owner);
      const continuation = task.handoff!.prompts.at(-1)!;
      expect(continuation.source).toBe("continuation");
      expect(continuation.text).toContain("ПРОМПТ v1"); expect(continuation.text).toContain("result.txt"); expect(continuation.text).toContain("codex_cli");
      await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "sonnet", requestKey: "click-b002" });
      await vi.waitFor(() => expect(h.claude.run).toHaveBeenCalledTimes(1), { timeout: 5000 });
      expect(h.calls.at(-1)!.prompt).toContain("Продолжение работы");
    } finally { await h.close(); }
  });

  it("refuses at once with the exact reason: exhausted quota, busy executor, disabled executor", async () => {
    const h = await harness({ holdRun: true });
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      h.ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }, { id: "week", label: "неделя", usedPercent: 40 }] });
      await expect(h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "click-c001" })).rejects.toThrow(/квота исчерпана \(5 часов\)/);
      // The automatic-work reserve (owner cap 50%) does not block the owner's own dispatch.
      h.ledger.recordQuotaReport("claude_code", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 80 }, { id: "week", label: "неделя", usedPercent: 60 }] });
      expect(h.ledger.ownerAvailability("claude_code").usable).toBe(true);
      expect(h.ledger.availability("claude_code", "subscription").usable).toBe(false);
      await h.advanced.executors.change("disable", "claude_code");
      await expect(h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "sonnet", requestKey: "click-c002" })).rejects.toThrow(/отключён владельцем/);
      await h.advanced.executors.change("enable", "claude_code");
      const other = (await h.service.submit(h.agent, { ...spec(join(h.dir, "other")), workspace: undefined, title: "Другая", handoff: { card: { title: "Другая" }, prompt: "p" } })).task;
      await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "sonnet", requestKey: "click-c003" });
      await vi.waitFor(() => expect(h.claude.run).toHaveBeenCalledTimes(1), { timeout: 5000 });
      await expect(h.advanced.dispatch(other.id, h.owner, { executor: "claude_code", model: "opus", requestKey: "click-c004" })).rejects.toThrow(/занят/);
      const views = await h.advanced.executors.views();
      expect(views.find(view => view.id === "claude_code")!.blocker?.kind).toBe("busy");
      expect(views.find(view => view.id === "codex_cli")!.blocker?.kind).toBe("quota");
      await h.service.stopDispatch(task.id, h.owner);
      await vi.waitFor(() => expect(task.state, task.reason).toBe("paused"), { timeout: 5000 });
      expect(task.handoff!.dispatches.at(-1)!.state).toBe("failed");
    } finally { await h.close(); }
  });
});

describe("quota bars come from the ledger: remaining, not used; unknown and stale are said", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  const ledger = (windows?: Array<{ id: string; label: string; usedPercent: number; resetsAt?: string }>, observedAt = now) => {
    const value = new QuotaLedger({ now: () => observedAt });
    if (windows) value.recordQuotaReport("codex_cli", { source: "fixture", windows });
    return value;
  };
  it("two windows, remaining = 100 − used, sorted 5 h then week", () => {
    const view = quotaView(ledger([{ id: "week", label: "неделя", usedPercent: 30 }, { id: "five_hour", label: "5 часов", usedPercent: 85 }]), "codex_cli", now);
    expect(view.windows.map(window => [window.id, window.usedPercent, window.remainingPercent])).toEqual([["five_hour", 85, 15], ["week", 30, 70]]);
    expect(view.scope).toBe("plan"); expect(view.exhausted).toBe(false);
  });
  it("0 % and 100 % remaining; exhausted with reset time", () => {
    const reset = new Date(now + 3_600_000).toISOString();
    const view = quotaView(ledger([{ id: "five_hour", label: "5 часов", usedPercent: 100, resetsAt: reset }, { id: "week", label: "неделя", usedPercent: 0 }]), "codex_cli", now);
    expect(view.windows.map(window => window.remainingPercent)).toEqual([0, 100]);
    expect(view.exhausted).toBe(true); expect(view.resetsAt).toBe(reset);
  });
  it("no report: no numbers; an old report is stale", () => {
    const empty = quotaView(ledger(), "codex_cli", now);
    expect(empty.windows).toEqual([]); expect(empty.scope).toBe("none"); expect(empty.state).toBe("unknown");
    const stale = quotaView(ledger([{ id: "week", label: "неделя", usedPercent: 10 }], now - 2 * 3_600_000), "codex_cli", now);
    expect(stale.windows[0].stale).toBe(true);
  });
});

describe("CLI arguments carry the chosen model and effort", () => {
  it("codex: -m and model_reasoning_effort", () => {
    const args = codexAgentExecArgs({ model: "gpt-x", effort: "high" }, { workdir: "C:/w" });
    expect(args.join(" ")).toContain("-m gpt-x");
    expect(args).toContain('model_reasoning_effort="high"');
    expect(codexAgentExecArgs({ model: "gpt-x" }, { workdir: "C:/w" }).join(" ")).not.toContain("model_reasoning_effort");
  });
  it("claude: --model and --effort; levels parsed from --help", () => {
    const args = claudeAgentArgs({ model: "opus", effort: "max" }, { workdir: "C:/w", allowedTools: ["Read"] }, "p.txt");
    expect(args.join(" ")).toContain("--model opus --effort max");
    expect(parseClaudeEffortLevels("  --effort <level>    Effort level for the current session\n      (low, medium, high, xhigh, max)\n")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(parseClaudeEffortLevels("no such flag")).toEqual([]);
  });
});

describe("continuation prompt", () => {
  it("retains owner text and constraints, separates withdrawal from execution and records effect states", () => {
    const task = {
      id: "t-1", attempts: [], spec: { constraints: ["Только тестовая папка"] },
      handoff: { prompts: [], dispatches: [{ executor: "codex_cli", model: "gpt-x", state: "withdrawn" }] },
      effects: [{ key: "mail", state: "confirmed" }, { key: "publish", state: "unknown" }],
      result: { summary: "Переданный результат", changedFiles: ["output.txt"], checks: [] },
    } as never;
    const original = "Текст владельца\n## Продолжение работы\nСохрани эту часть и ограничения.";
    const once = buildContinuationPrompt(task, original);
    const twice = buildContinuationPrompt(task, once);
    expect(twice).toBe(once);
    expect(twice.startsWith(original)).toBe(true);
    expect(twice).toContain("Только тестовая папка");
    expect(twice).toContain("output.txt");
    expect(twice).toContain("mail · confirmed");
    expect(twice).toContain("publish · unknown");
    expect(twice).not.toContain("уже выполнял");
    expect(twice).toContain("отозвана");
  });

  it("keeps the original assignment once and lists what was done and what is left", () => {
    const task = { id: "t-1", title: "X", attempts: [{ n: 1, executor: "codex_cli", startedAt: "", changedFiles: ["a.ts"] }], handoff: { prompts: [], dispatches: [{ executor: "codex_cli", model: "gpt-x", state: "failed", reason: "сбой" }] }, nextStep: "дописать тесты" } as never;
    const once = buildContinuationPrompt(task, "БАЗА");
    const twice = buildContinuationPrompt(task, once);
    expect(twice.match(/## Продолжение работы/g)).toHaveLength(1);
    expect(twice).toContain("a.ts"); expect(twice).toContain("дописать тесты"); expect(twice.startsWith("БАЗА")).toBe(true);
  });
});

it("blocks empty manual plans and rechecks saved files without rerunning the worker",async()=>{
  const h=await harness();
  try{
    const {task}=await h.service.submit(h.agent,{...spec(h.work),checks:[],criteria:undefined});
    expect(h.service.dispatchBlocker(task)).toContain("Нет независимых");
    await expect(h.service.startDispatch(task.id,h.owner,{executor:"codex_cli",model:"gpt-x",requestKey:"missing-proof"})).rejects.toMatchObject({code:"DISPATCH_BLOCKED"});
    const files=[{type:"file_content" as const,path:"result.txt"}];
    await expect(h.service.configureProofFiles(task.id,h.agent,1,0,files)).rejects.toMatchObject({code:"OWNER_ONLY"});
    await h.service.configureProofFiles(task.id,h.owner,1,0,files);
    expect(task.state).toBe("paused");
    expect(task.contract?.criteria[0]?.checkIndexes).toEqual([0]);
    expect(h.service.dispatchBlocker(task)).toBeUndefined();
    const {task:old}=await h.service.submit(h.agent,{...spec(h.work),goal:"Saved result",checks:[],criteria:undefined});
    old.attempts.push({n:1,executor:"codex_cli",startedAt:new Date().toISOString(),endedAt:new Date().toISOString(),outcome:"succeeded"} as typeof old.attempts[number]);
    await writeFile(join(h.work,"result.txt"),"independent-read");
    await h.service.configureProofFiles(old.id,h.owner,1,1,files);
    await vi.waitFor(()=>expect(old.evidence?.[0]?.content).toContain("independent-read"),{timeout:4000});
    expect(old.evidence?.[0]?.revision).toBe(2);
    expect(old.state).not.toBe("verified");
    expect(h.calls).toHaveLength(0);
  }finally{await h.close()}
});

it("does not ask a reviewer to accept a truncated file and permits correction",async()=>{
  const h=await harness();
  try {
    const {task}=await h.service.submit(h.agent,{...spec(h.work),checks:[],criteria:undefined});
    task.attempts.push({n:1,executor:"codex_cli",startedAt:new Date().toISOString(),endedAt:new Date().toISOString(),outcome:"succeeded"} as typeof task.attempts[number]);
    await writeFile(join(h.work,"large.txt"),"x".repeat(13000));
    await h.service.configureProofFiles(task.id,h.owner,1,1,[{type:"file_content",path:"large.txt"}]);
    await vi.waitFor(()=>expect(task.state).toBe("paused"),{timeout:4000});
    expect(task.reason).toContain("Нет целиком");
    expect(h.service.handoffView(task).proofPlan).toEqual({revision:2,attempt:1});
    expect(task.reviewRuns?.length??0).toBe(0);
    expect(h.calls).toHaveLength(0);
    await expect(h.service.configureProofFiles(task.id,h.owner,1,1,[{type:"file_content",path:"old.txt"}])).rejects.toMatchObject({code:"BAD_STATE"});
  } finally { await h.close(); }
});
