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
import { namedExecutor } from "./owner-executor-choice";
import { buildContinuationPrompt, handoffCardView, handoffStatus } from "./handoff";
import { taskView } from "./task-view";
import { parseDispatchRequest, preparedTaskSpec } from "../routes/advanced-dispatch";
import { codexAgentExecArgs } from "../services/codex-cli";
import { claudeAgentArgs, parseClaudeEffortLevels } from "../services/claude-code-cli";

type Step = (n: number, ctx: ExecutorRunContext) => Promise<Partial<Awaited<ReturnType<ExecutorAdapter["run"]>>> | void>;
async function harness(options: { fail?: boolean; holdRun?: boolean; step?: Step; dir?: string } = {}) {
  const dir = options.dir ?? await mkdtemp(join(tmpdir(), "handoff-")), store = new AgentOpsStore(join(dir, "data")), work = join(dir, "work");
  await mkdir(work, { recursive: true });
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
      if (options.step) { const n = calls.length, result = await options.step(n, ctx); return { ok: true, message: "done", model: ctx.model, sessionId: `session-${id}-${n}`, externalEffects: "none" as const, ...result } as Awaited<ReturnType<ExecutorAdapter["run"]>>; }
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
  const stop = async () => { release(); service.close(); await service.drain(); await store.flush(); };
  const close = async () => { await stop(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); };
  return { dir, work, store, service, advanced, dispatcher, ledger, owner, agent, codex, claude, local, calls, release: () => release(), stop, close };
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
      // The verdict is saved a moment before the check leaves the running list.
      await vi.waitFor(() => expect(h.service.ownerReview(task.id, h.owner, { reviewId, decision: "rework", note: "Исправить" }))
        .rejects.toMatchObject({ code: "GOAL_CLOSED" }), { timeout: 5000 });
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

  it("suggests an executor from the live list with its quota, names the reasons of the rest, and starts nobody", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.owner, spec(h.work));
      const first = await h.advanced.recommend(task.id, h.owner);
      expect(first.recommended).toMatchObject({ executor: expect.stringMatching(/^(codex_cli|claude_code)$/), model: expect.any(String), available: true });
      expect(first.candidates.map(item => item.executor).sort()).toEqual(["claude_code", "codex_cli"]);
      // An exhausted subscription is passed over and says why.
      h.ledger.recordQuotaReport(first.recommended!.executor, { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] });
      const second = await h.advanced.recommend(task.id, h.owner);
      expect(second.recommended?.executor).not.toBe(first.recommended!.executor); expect(second.candidates.find(item => item.executor === first.recommended!.executor)).toMatchObject({ available: false, reason: expect.stringMatching(/[а-я]/i) });
      expect(h.calls).toEqual([]); expect(h.service.get(task.id)).toMatchObject({ state: "paused", attempts: [] });
    } finally { await h.close(); }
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
      // The verdict is saved a moment before the finished attempt leaves the running list.
      await vi.waitFor(() => expect(h.service.dispatchBlocker(conflict)).toContain("Повтор запрещён"), { timeout: 5000 });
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

  it("a failed attempt goes on with the same executor only; withdrawn by the owner, it may go to another", async () => {
    const h = await harness({ fail: true });
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      await h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "click-b001" });
      await vi.waitFor(() => expect(task.handoff!.dispatches, task.reason).toHaveLength(2), { timeout: 5000 });
      await new Promise(resolve => setTimeout(resolve, 200));
      // A technical break waits its pause before the next try; nobody else takes the task.
      expect(h.codex.run).toHaveBeenCalledTimes(1); expect(h.claude.run).not.toHaveBeenCalled(); expect(h.local.run).not.toHaveBeenCalled();
      expect(task.reason).toMatch(/продолжу сама, исполнитель тот же \(codex_cli · gpt-x\).*сбой процесса/);
      expect(task.handoff!.dispatches[1]).toMatchObject({ state: "scheduled", auto: true, executor: "codex_cli", model: "gpt-x" });
      await h.service.withdrawDispatch(task.id, h.owner);
      expect(task.handoff!.dispatches[0]).toMatchObject({ state: "failed", changedFiles: ["result.txt"] });
      expect(task.reason).toMatch(/Готова к передаче.*отозвана владельцем/);
      await h.service.prepareContinuation(task.id, h.owner);
      const continuation = task.handoff!.prompts.at(-1)!;
      expect(continuation.source).toBe("continuation");
      expect(continuation.text).toContain("ПРОМПТ v1"); expect(continuation.text).toContain("result.txt"); expect(continuation.text).toContain("codex_cli");
      await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "sonnet", requestKey: "click-b002" });
      await vi.waitFor(() => expect(h.claude.run).toHaveBeenCalledTimes(1), { timeout: 5000 });
      expect(h.calls.at(-1)!.prompt).toContain("Продолжение работы");
    } finally { await h.close(); }
  });

  const wants = (work: string) => ({ ...spec(work), checks: [{ type: "file_contains" as const, path: "result.txt", text: "готово" }] });
  const write = (ctx: ExecutorRunContext, text: string) => writeFile(join(ctx.workdir!, "result.txt"), text);

  it("goes on by itself after one expired login and calls the owner after the second", async () => {
    let fail = 1;
    const h = await harness({ step: async (_n, ctx) => { if (fail-- > 0) return { ok: false, failureClass: "auth" as const, message: "401 OAuth access token has expired" }; await writeFile(join(ctx.workdir!, "result.txt"), "готово"); } });
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "opus", effort: "high", requestKey: "auth-expired-1" });
      await vi.waitFor(() => expect(task.handoff!.dispatches.at(-1)).toMatchObject({ state: "scheduled", auto: true }), { timeout: 9000 });
      expect(task.reason).not.toContain("нужен вход владельца");
      const entry = h.ledger.entry("claude_code"); entry.auth = { state: "ok" }; entry.nextAttemptAt = undefined;
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 9000 });
    } finally { await h.close(); }
  }, 25_000);

  it("the owner's answer to a blocked task reaches the executor he chose, even if a restart left the old dispatch open", async () => {
    const h = await harness({ step: async (n, ctx) => write(ctx, n < 2 ? "черновик" : "готово") });
    try {
      const { task } = await h.service.submit(h.agent, wants(h.work));
      await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "opus", effort: "high", requestKey: "answer-1" });
      await vi.waitFor(() => expect(h.claude.run).toHaveBeenCalledTimes(1), { timeout: 9000 });
      await vi.waitFor(() => expect(task.attempts.at(-1)?.endedAt).toBeTruthy(), { timeout: 9000 });
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 9000 });
      // The state of WanGP on 24.12.2026: blocked with a question, the finished attempt's dispatch still «running».
      task.handoff!.dispatches.at(-1)!.state = "running"; task.state = "blocked"; task.ownerReason = "owner_decision";
      await h.service.resolve(task.id, h.owner, "continue", "сделай пункт 2");
      expect(task.reason).not.toContain("уже состоялась"); expect(task.handoff!.dispatches.at(-1)).toMatchObject({ auto: true, executor: "claude_code", model: "opus" });
      await vi.waitFor(() => expect(h.calls.at(-1)!.prompt).toContain("сделай пункт 2"), { timeout: 9000 });
    } finally { await h.close(); }
  }, 40_000);

  it("starts the owner's dispatch even when the tool catalog never answers", async () => {
    const h = await harness();
    try {
      const hung = vi.fn(() => new Promise<string>(() => undefined));
      Object.assign((h.service as unknown as { deps: object }).deps, { toolHints: hung, knowledgeHints: hung });
      const { task } = await h.service.submit(h.agent, spec(h.work));
      await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "opus", effort: "high", requestKey: "hung-catalog" });
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 5000 });
      expect(hung).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });

  it("D-31: remarks go back to the same model until the result is accepted; nobody else is asked", async () => {
    const h = await harness({ step: async (n, ctx) => write(ctx, n < 3 ? `черновик ${n}` : "готово") });
    try {
      const { task } = await h.service.submit(h.agent, wants(h.work));
      await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "opus", effort: "high", requestKey: "till-end-1" });
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 9000 });
      expect(h.claude.run).toHaveBeenCalledTimes(3); expect(h.codex.run).not.toHaveBeenCalled(); expect(h.local.run).not.toHaveBeenCalled();
      expect(h.calls.map(call => [call.model, call.effort])).toEqual([["opus", "high"], ["opus", "high"], ["opus", "high"]]);
      expect(h.calls[1]!.prompt).toContain("ПРОМПТ v1"); expect(h.calls[1]!.prompt).toContain("Продолжение работы"); expect(h.calls[1]!.prompt).toContain("file_contains");
      expect(task.handoff!.dispatches.map(item => [Boolean(item.auto), item.state])).toEqual([[false, "finished"], [true, "finished"], [true, "finished"]]);
    } finally { await h.close(); }
  }, 15_000);

  it("D-31: the same remark three times without any change of the result ends in the owner's decision, not in a loop", async () => {
    const h = await harness({ step: async (_n, ctx) => write(ctx, "то же самое") });
    try {
      const { task } = await h.service.submit(h.agent, wants(h.work));
      await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "opus", requestKey: "same-again-1" });
      await vi.waitFor(() => expect(task.handoff!.dispatches.at(-1)!.stopped, task.reason).toMatch(/три раза подряд/), { timeout: 9000 });
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(h.claude.run).toHaveBeenCalledTimes(3); expect(task.state).toBe("paused"); expect(h.codex.run).not.toHaveBeenCalled();
      expect(taskView(task)).toMatchObject({ needsOwner: true, next: expect.stringContaining("три раза подряд") });
    } finally { await h.close(); }
  }, 15_000);

  it("tells an executor with its own branch, in every continuation too, that main is not his to change", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      const own = { ...task, worktree: { path: h.work, branch: "agent/x", repo: h.dir } } as typeof task;
      const again = buildContinuationPrompt(own, "ПРОМПТ v1");
      expect(again.match(/ничего в них не вливай/g)).toHaveLength(1);
      expect(buildContinuationPrompt(own, again).match(/ничего в них не вливай/g)).toHaveLength(1);
      expect(buildContinuationPrompt(task, "ПРОМПТ v1")).not.toContain("не вливай");
    } finally { await h.close(); }
  });

  it("D-31: ever-changing but never accepted work stops after six tries", async () => {
    const h = await harness({ step: async (n, ctx) => write(ctx, `версия ${n}`) });
    try {
      const { task } = await h.service.submit(h.agent, wants(h.work));
      await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "opus", requestKey: "never-ends-1" });
      await vi.waitFor(() => expect(task.handoff!.dispatches.at(-1)!.stopped, task.reason).toMatch(/сделано попыток: 6/), { timeout: 12_000 });
      expect(h.claude.run).toHaveBeenCalledTimes(6);
      // The owner's own press starts a new count.
      await vi.waitFor(() => h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "sonnet", requestKey: "never-ends-2" }), { timeout: 5000 });
      await vi.waitFor(() => expect(h.calls.at(-1)!.model).toBe("sonnet"), { timeout: 5000 });
    } finally { await h.close(); }
  }, 20_000);

  it("D-31: a closed quota in the middle waits for its reset and goes on by itself with the same model", async () => {
    const h = await harness({ step: async (n, ctx) => { await write(ctx, n === 1 ? "начато" : "готово"); return n === 1 ? { ok: false, failureClass: "quota_exhausted" as const, message: "Лимит подписки Claude исчерпан.", resetsAt: new Date(Date.now() + 3_600_000).toISOString() } : undefined; } });
    try {
      const { task } = await h.service.submit(h.agent, wants(h.work));
      await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "opus", requestKey: "quota-mid-1" });
      await vi.waitFor(() => expect(task.handoff!.dispatches, task.reason).toHaveLength(2), { timeout: 5000 });
      await vi.waitFor(() => expect(task.reason).toMatch(/В очереди: .*(квота|лимит)/i), { timeout: 5000 });
      expect(h.calls).toHaveLength(1); expect(handoffStatus(task).code).toBe("scheduled");
      h.ledger.recordSuccess("claude_code"); h.ledger.recordQuotaReport("claude_code", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 0 }, { id: "week", label: "неделя", usedPercent: 10 }] });
      h.service.kick();
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 5000 });
      expect(h.calls.map(call => call.model)).toEqual(["opus", "opus"]);
    } finally { await h.close(); }
  }, 15_000);

  it("D-31: the owner's stop and pause are final; work left by the older rule is taken up after a restart", async () => {
    const h = await harness({ holdRun: true, step: async (_n, ctx) => write(ctx, "рано") });
    const { task } = await h.service.submit(h.agent, wants(h.work));
    await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "opus", requestKey: "stop-mine-1" });
    await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 5000 });
    await h.service.stopDispatch(task.id, h.owner);
    await vi.waitFor(() => expect(task.state, task.reason).toBe("paused"), { timeout: 5000 });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(task.handoff!.dispatches).toHaveLength(1); expect(h.calls).toHaveLength(1);
    // Exactly what lay in the store on 23.12.2026: Opus finished, the result was returned, nobody went on.
    const { task: left } = await h.service.submit(h.agent, { ...wants(h.work), title: "Осталась", goal: "Другая работа" });
    const at = new Date().toISOString();
    left.handoff!.dispatches.push({ id: "d-old", requestKey: "old-press-1", by: "owner", requestedAt: at, executor: "claude_code", model: "opus", effort: "medium", promptVersion: 1, isolation: "shared", timeoutMinutes: 90, state: "finished", attemptN: 1, endedAt: at });
    left.attempts.push({ n: 1, executor: "claude_code", startedAt: at, endedAt: at, dispatchId: "d-old", outcome: "succeeded", strategy: "manual-1", changedFiles: ["a.ts"] } as unknown as (typeof left.attempts)[number]);
    left.reviews = [{ id: "r1", at, attempt: 1, revision: 1, decision: "continue", reason: "Нет проверки", nextStep: "Добавить проверку", criteria: [], evidenceIds: [] } as unknown as NonNullable<typeof left.reviews>[number]];
    left.reason = "Готова к передаче. Приёмщик не подтвердил результат: Нет проверки"; left.spec.executor = "claude_code"; left.workdir = h.work;
    await h.store.saveTask(left); await h.stop();
    const again = await harness({ dir: h.dir, step: async (_n, ctx) => write(ctx, "готово") });
    try {
      const resumed = again.service.get(left.id)!;
      await vi.waitFor(() => expect(resumed.state, resumed.reason).toBe("verified"), { timeout: 8000 });
      expect(again.calls).toHaveLength(1); expect(again.calls[0]).toMatchObject({ model: "opus", effort: "medium" }); expect(again.calls[0]!.prompt).toContain("Добавить проверку");
      expect(again.service.get(task.id)!.handoff!.dispatches).toHaveLength(1);
    } finally { await again.close(); }
  }, 25_000);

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

  it("a queued task starts only after the dependency is accepted, and shows its position and reason meanwhile", async () => {
    const h = await harness();
    try {
      const upstream = (await h.service.submit(h.agent, { ...spec(join(h.dir, "upstream")), workspace: undefined, title: "Сначала", handoff: { card: { title: "Сначала" }, prompt: "p" } })).task;
      const { task } = await h.service.submit(h.agent, spec(h.work));
      task.dependsOn = [upstream.id];
      const queued = await h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", effort: "low", requestKey: "queue-dep-1", mode: "queue" });
      // Taking the task over by hand keeps the owner's exact choice and does not drop the dependency.
      expect(queued.dispatch).toMatchObject({ state: "scheduled", deferred: true, executor: "codex_cli", model: "gpt-x", effort: "low" });
      expect(task.dependsOn).toEqual([upstream.id]);
      await vi.waitFor(() => expect(task.reason).toMatch(/В очереди: Ждёт готового результата «Сначала»/), { timeout: 5000 });
      expect(h.calls).toHaveLength(0);
      const view = h.service.handoffView(task);
      expect(view.status.label).toBe("В очереди");
      expect(view.dependencies).toEqual([upstream.id]);
      expect(view.queue).toMatchObject({ position: 1, total: 1 });
      // The executor's own answer is not acceptance: only a verified dependency releases the queue.
      upstream.state = "awaiting_verification";
      h.service.kick();
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(h.calls).toHaveLength(0);
      expect(task.handoff!.dispatches[0]!.state).toBe("scheduled");
      upstream.state = "verified";
      h.service.kick();
      await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 5000 });
      expect(h.calls[0]).toMatchObject({ model: "gpt-x", effort: "low" });
      expect(task.handoff!.dispatches).toHaveLength(1);
    } finally { await h.close(); }
  });

  it("does not queue a new authorization while the previous outcome is unknown", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      task.state = "unknown_outcome";
      await expect(h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "queue-unknown-1", mode: "queue" }))
        .rejects.toMatchObject({ code: "DISPATCH_BLOCKED" });
      expect(task.handoff?.dispatches ?? []).toHaveLength(0);
      expect(h.calls).toHaveLength(0);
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

/**
 * D-28 clarification of 21.12.2026 («В очередь»): the saved authorization, the deterministic recommendation and the
 * safe start boundary. Nothing here calls a live subscription CLI — the executors are the harness mocks.
 */
describe("D-28 «В очередь»: сохранённая авторизация и безопасная граница запуска", () => {
  const second = (h: Awaited<ReturnType<typeof harness>>, title: string) =>
    h.service.submit(h.agent, { ...spec(join(h.dir, title)), workspace: undefined, title, handoff: { card: { title }, prompt: "p" } }).then(result => result.task);

  it("рекомендация — бесплатное детерминированное чтение router/ladder и живого каталога, исполнителя не трогает", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      const first = await h.advanced.recommend(task.id, h.owner);
      const again = await h.advanced.recommend(task.id, h.owner);
      // Same inputs, same advice: no model is asked, nothing is random.
      expect(again).toEqual(first);
      expect(first.candidates.map(item => item.executor)).toEqual(h.service.rank(task).map(route => route.executorId).filter(id => id !== "local_route"));
      expect(first.recommended).toMatchObject({ executor: "codex_cli", available: true });
      expect(first.recommended!.quota).toBeDefined();
      expect(first.reason).toContain("журнала");
      expect(first.nextCandidate?.executor).toBe("claude_code");
      // Advice is not a dispatch: no executor call, no authorization, no state change.
      expect(h.calls).toHaveLength(0);
      expect(h.codex.run).not.toHaveBeenCalled();
      expect(h.claude.run).not.toHaveBeenCalled();
      expect(task.handoff?.dispatches ?? []).toHaveLength(0);
      expect(task.state).toBe("paused");
    } finally { await h.close(); }
  });

  it("рекомендация не выдумывает готовность: отключённый уходит из списка, исчерпанная квота — к следующему кандидату", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      await h.advanced.executors.change("disable", "codex_cli");
      const withoutCodex = await h.advanced.recommend(task.id, h.owner, true);
      expect(withoutCodex.candidates.some(item => item.executor === "codex_cli")).toBe(false);
      expect(withoutCodex.recommended?.executor).toBe("claude_code");
      h.ledger.recordQuotaReport("claude_code", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] });
      const nobody = await h.advanced.recommend(task.id, h.owner, true);
      expect(nobody.recommended).toBeUndefined();
      expect(nobody.reason).toContain("сейчас никого");
      expect(nobody.candidates.find(item => item.executor === "claude_code")).toMatchObject({ available: false });
      expect(nobody.candidates.find(item => item.executor === "claude_code")!.quota!.exhausted).toBe(true);
      expect(h.calls).toHaveLength(0);
    } finally { await h.close(); }
  });

  it("очередь хранит ровно выбранное: версию промпта, папку, изоляцию, права, модель и усилие — и доносит их до старта", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      const workspace = join(h.dir, "queued-space");
      await mkdir(workspace, { recursive: true });
      const { dispatch } = await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "opus", effort: "medium", requestKey: "queue-keep-1", mode: "queue",
        prompt: "ПРОМПТ ОЧЕРЕДИ v7", workspace, isolation: "shared", permissions: { shell: "tests" }, timeoutMinutes: 45 });
      const version = task.handoff!.prompts.at(-1)!;
      expect(version.text).toBe("ПРОМПТ ОЧЕРЕДИ v7");
      expect(dispatch).toMatchObject({ state: "scheduled", deferred: true, executor: "claude_code", model: "opus", effort: "medium",
        promptVersion: version.n, workspace, isolation: "shared", timeoutMinutes: 45, permissions: { shell: "tests" } });
      // The saved authorization is what actually runs: no silent substitution between the click and the start.
      await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 20_000 });
      expect(h.calls[0]).toMatchObject({ model: "opus", effort: "medium", workdir: workspace });
      expect(h.calls[0]!.prompt).toContain("ПРОМПТ ОЧЕРЕДИ v7");
      expect(h.claude.run).toHaveBeenCalledTimes(1);
      expect(h.codex.run).not.toHaveBeenCalled();
      expect(task.handoff!.dispatches).toHaveLength(1);
    } finally { await h.close(); }
  }, 45_000);

  it("немедленная отправка по-прежнему отказывает при занятом исполнителе, а «В очередь» ждёт и стартует сама", async () => {
    const h = await harness({ holdRun: true });
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      const other = await second(h, "Вторая");
      await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "sonnet", requestKey: "busy-now-1" });
      await vi.waitFor(() => expect(h.claude.run).toHaveBeenCalledTimes(1), { timeout: 20_000 });
      // D-28 unchanged: the immediate button still refuses with the exact reason.
      await expect(h.advanced.dispatch(other.id, h.owner, { executor: "claude_code", model: "opus", requestKey: "busy-now-2" })).rejects.toThrow(/занят/);
      const queued = await h.advanced.dispatch(other.id, h.owner, { executor: "claude_code", model: "opus", requestKey: "busy-queue-1", mode: "queue" });
      expect(queued.dispatch.state).toBe("scheduled");
      await vi.waitFor(() => expect(h.service.handoffView(other).queue!.reason).toMatch(/занят|принимает задачу/), { timeout: 20_000 });
      expect(h.service.handoffView(other).queue).toMatchObject({ position: 1, total: 1, safeNow: false });
      expect(h.calls).toHaveLength(1);
      // The precheck runs again at the safe boundary, and only then does the executor start.
      h.release();
      await vi.waitFor(() => expect(h.calls).toHaveLength(2), { timeout: 20_000 });
      expect(h.calls[1]).toMatchObject({ model: "opus" });
      // The refused immediate click authorized nothing; the queued one ran exactly one attempt of the chosen model.
      expect(other.handoff!.dispatches.filter(item => item.requestKey === "busy-now-2")).toHaveLength(0);
      expect(other.handoff!.dispatches.filter(item => item.requestKey === "busy-queue-1")).toHaveLength(1);
      expect(other.handoff!.dispatches.filter(item => item.attemptN !== undefined)).toHaveLength(1);
    } finally { await h.close(); }
  }, 45_000);

  it("тот же requestKey ставит в очередь один раз и не подменяет сохранённую модель", async () => {
    const h = await harness({ holdRun: true });
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      const first = await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "opus", effort: "high", requestKey: "queue-once-1", mode: "queue" });
      const repeat = await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "sonnet", effort: "low", requestKey: "queue-once-1", mode: "queue" });
      expect(repeat.deduplicated).toBe(true);
      expect(repeat.dispatch.id).toBe(first.dispatch.id);
      expect(repeat.dispatch).toMatchObject({ model: "opus", effort: "high" });
      expect(task.handoff!.dispatches).toHaveLength(1);
      await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 20_000 });
      expect(h.calls[0]).toMatchObject({ model: "opus", effort: "high" });
      // One authorization is one attempt: the queue does not retry it by itself.
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(h.calls).toHaveLength(1);
    } finally { await h.close(); }
  }, 45_000);

  it("две задачи в одной папке не идут параллельно: ждёт существующая блокировка рабочей копии", async () => {
    const h = await harness({ holdRun: true });
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      const sameFolder = (await h.service.submit(h.agent, { ...spec(h.work), title: "Та же папка", allowDuplicate: true, handoff: { card: { title: "Та же папка" }, prompt: "p" } })).task;
      await h.advanced.dispatch(task.id, h.owner, { executor: "claude_code", model: "sonnet", requestKey: "lock-now-1" });
      await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 20_000 });
      await h.advanced.dispatch(sameFolder.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "lock-queue-1", mode: "queue" });
      await vi.waitFor(() => expect(h.service.handoffView(sameFolder).queue!.reason).toMatch(/Рабочая папка занята задачей/), { timeout: 20_000 });
      expect(h.service.handoffView(sameFolder).queue!.reason).toContain(task.id);
      expect(h.calls).toHaveLength(1);
      h.release();
      await vi.waitFor(() => expect(h.calls).toHaveLength(2), { timeout: 20_000 });
      expect(h.calls[1]).toMatchObject({ model: "gpt-x" });
    } finally { await h.close(); }
  }, 45_000);

  it("порядок задаёт владелец: приоритет важнее времени ожидания, пауза держит очередь, отмена снимает её без запуска", async () => {
    const h = await harness();
    try {
      h.ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] });
      const early = (await h.service.submit(h.agent, { ...spec(join(h.dir, "early")), workspace: undefined, title: "Раньше", priority: 10, allowDuplicate: true, handoff: { card: { title: "Раньше" }, prompt: "p" } })).task;
      const important = (await h.service.submit(h.agent, { ...spec(join(h.dir, "important")), workspace: undefined, title: "Важнее", priority: 70, allowDuplicate: true, handoff: { card: { title: "Важнее" }, prompt: "p" } })).task;
      await h.advanced.dispatch(early.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "order-early-1", mode: "queue" });
      await h.advanced.dispatch(important.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "order-important-1", mode: "queue" });
      // The later but more important task is first in line: waiting time does not overtake the owner's order.
      await vi.waitFor(() => expect(h.service.handoffView(important).queue).toMatchObject({ position: 1, total: 2, priority: 70 }), { timeout: 20_000 });
      expect(h.service.handoffView(early).queue).toMatchObject({ position: 2, total: 2, priority: 10 });
      expect(h.service.handoffView(early).queue!.reason).toMatch(/квота исчерпана/);
      expect(h.calls).toHaveLength(0);
      await h.service.pause(important.id, h.owner);
      expect(h.service.handoffView(important).queue!.reason).toBe("Поставлена на паузу владельцем.");
      await h.service.cancel(early.id, h.owner, "Больше не нужна");
      expect(early.state).toBe("cancelled");
      expect(early.handoff!.dispatches[0]!.attemptN).toBeUndefined();
      expect(h.calls).toHaveLength(0);
    } finally { await h.close(); }
  });

  it("исчерпанная квота держит очередь с точной причиной и сама отпускает её, когда журнал сообщает остаток", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      h.ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] });
      await h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", effort: "low", requestKey: "quota-queue-1", mode: "queue" });
      await vi.waitFor(() => expect(task.reason).toMatch(/В очереди: .*квота исчерпана \(5 часов\)/), { timeout: 20_000 });
      expect(h.calls).toHaveLength(0);
      expect(task.handoff!.dispatches[0]!.state).toBe("scheduled");
      // The queue re-reads the same ledger instead of guessing: room appears, the authorization starts once.
      h.ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 10 }] });
      h.service.kick();
      await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 20_000 });
      expect(h.calls[0]).toMatchObject({ model: "gpt-x", effort: "low" });
    } finally { await h.close(); }
  }, 45_000);

  it("постоянный отказ не ждут вечно: через два часа одного и того же препятствия решает владелец", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      h.ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] });
      await h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "escalate-1", mode: "queue" });
      await vi.waitFor(() => expect(task.reason).toMatch(/В очереди: .*квота исчерпана/), { timeout: 20_000 });
      // Two hours of the very same obstacle: the queue stops guessing and asks the owner instead of retrying forever.
      task.handoff!.dispatches[0]!.waitingSince = new Date(Date.now() - 2 * 60 * 60_000 - 1_000).toISOString();
      task.nextAttemptAt = undefined;
      h.service.kick();
      await vi.waitFor(() => expect(task.state).toBe("blocked"), { timeout: 20_000 });
      expect(task.ownerReason).toBe("owner_decision");
      expect(task.reason).toMatch(/codex_cli · gpt-x не может начаться уже 1[12][0-9] мин/);
      expect(task.reason).toMatch(/квота исчерпана/);
      expect(task.reason).toMatch(/Выберите другого исполнителя или модель, отложите или отмените/);
      // Still exactly nothing sent: the saved choice is untouched and the executor was never called.
      expect(h.calls).toHaveLength(0);
      expect(task.handoff!.dispatches[0]).toMatchObject({ state: "scheduled", executor: "codex_cli", model: "gpt-x", deferred: true });
    } finally { await h.close(); }
  }, 45_000);

  it.each([
    ["Переключи на чаижпт\n\nОбсуждение и обоснование: /api/x\nРешение: decision-1", "codex_cli"], ["Возьми кодекс вместо гидрогенума", "codex_cli"], ["с Гидрогена на Codex", "codex_cli"], ["ChatGPT", "codex_cli"],
    ["не Codex, а Клода", "claude_code"], ["пусть делает гидроген", "gemini-4-hydrogen"], ["лучше Гелием", "gemini-helium"],
    ["Codex или Claude", undefined], ["не бери кодекс", undefined], ["подожди Гидроген", undefined], ["продолжай", undefined], ["", undefined]
  ])("слова владельца «%s» → %s", (note, expected) => {
    const named = namedExecutor(note); expect(named?.model ?? named?.executor).toBe(expected);
  });

  it("ответ «возьми Клода» переключает застрявшую отправку, а «продолжай» даёт ей новое время, а не тот же вопрос", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      h.ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] });
      await h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "switch-1", mode: "queue" });
      const stuck = async () => {
        await vi.waitFor(() => expect(task.reason).toMatch(/квота исчерпана/), { timeout: 20_000 });
        task.handoff!.dispatches[0]!.waitingSince = new Date(Date.now() - 2 * 60 * 60_000 - 1_000).toISOString(); h.service.kick();
        await vi.waitFor(() => expect(task.state).toBe("blocked"), { timeout: 20_000 });
      };
      await stuck();
      await h.service.resolve(task.id, h.owner, "continue", "продолжай");
      await vi.waitFor(() => expect(task.reason).toMatch(/В очереди: .*квота исчерпана/), { timeout: 20_000 });
      expect(task.state).toBe("paused"); expect(h.calls).toHaveLength(0);
      await stuck();
      // An agent's words never choose for the owner.
      await h.service.resolve(task.id, h.agent, "continue", "возьми Клода");
      expect(task.handoff!.dispatches).toHaveLength(1);
      await stuck();
      await h.service.resolve(task.id, h.owner, "continue", "Возьми Клода вместо Кодекса");
      expect(task.handoff!.dispatches[0]).toMatchObject({ state: "withdrawn", executor: "codex_cli" });
      await vi.waitFor(() => expect(h.claude.run).toHaveBeenCalledTimes(1), { timeout: 20_000 });
      expect(h.calls[0]).toMatchObject({ model: "sonnet" }); expect(h.codex.run).not.toHaveBeenCalled();
      expect(task.handoff!.dispatches[1]).toMatchObject({ executor: "claude_code", by: h.owner.id, promptVersion: task.handoff!.dispatches[0]!.promptVersion });
    } finally { await h.close(); }
  }, 60_000);

  it("режим «Компьютер свободен» держит очередь, пока компьютер нужен владельцу", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, { ...spec(h.work), runWhen: "computer_free" });
      await h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-x", requestKey: "mode-queue-1", mode: "queue" });
      await vi.waitFor(() => expect(task.reason).toContain("включится режим «Компьютер свободен»"), { timeout: 20_000 });
      expect(h.calls).toHaveLength(0);
      expect(h.service.handoffView(task).runWhen).toBe("computer_free");
    } finally { await h.close(); }
  });

  it("HTTP принимает оба режима одного тела запроса и не угадывает недостающее", () => {
    const base = { executor: "claude_code", model: "opus", effort: "medium", requestKey: "owner:t-1:abc12345" };
    // «Запустить сейчас» is the default: a body without mode is never silently queued.
    expect(parseDispatchRequest({ ...base })).toMatchObject({ mode: "now", executor: "claude_code", model: "opus", effort: "medium" });
    expect(parseDispatchRequest({ ...base, mode: "queue", isolation: "worktree", workspace: "Y:\\Процесс\\X", timeoutMinutes: 45, permissions: { shell: "tests", network: false } }))
      .toMatchObject({ mode: "queue", isolation: "worktree", workspace: "Y:\\Процесс\\X", timeoutMinutes: 45, permissions: { shell: "tests", network: false } });
    // An unknown mode is not a queue, and the model is a required explicit choice.
    expect(parseDispatchRequest({ ...base, mode: "later" }).mode).toBe("now");
    expect(() => parseDispatchRequest({ ...base, model: "" })).toThrow(/модель/);
    expect(() => parseDispatchRequest({ executor: "claude_code", model: "opus" })).toThrow(/requestKey/);
    expect(parseDispatchRequest({ ...base, mode: "queue", permissions: { shell: "root" } }).permissions).toEqual({});
  });

  it("состояния владельцу названы явно: можно запустить, в очереди, ожидает, недоступно — и ничего сверх доказанного", () => {
    const manual = (patch: Record<string, unknown>) => handoffStatus({ state: "paused", spec: { dispatch: "manual", handoff: { prompt: "p" } }, handoff: { prompts: [], dispatches: [] }, ...patch } as never);
    expect(manual({}).label).toBe("Готова к передаче");
    expect(manual({ handoff: { prompts: [], dispatches: [{ state: "scheduled" }] } }).label).toBe("В очереди");
    expect(manual({ handoff: { prompts: [], dispatches: [{ state: "scheduled" }] }, pauseRequestedAt: "2026-12-21T19:00:00Z" }).label).toBe("Приостановлена");
    expect(manual({ state: "blocked" }).label).toBe("Нужно решение владельца");
    expect(manual({ state: "unknown_outcome" }).label).toBe("Неизвестный результат");
    expect(manual({ state: "awaiting_verification" }).label).toBe("Ожидает проверки");
    // A started process without the executor's own receipt is «Отправляется», not «Принята исполнителем».
    expect(manual({ state: "running", handoff: { prompts: [], dispatches: [{ state: "running" }] } }).label).toBe("Отправляется");
    expect(manual({ state: "running", handoff: { prompts: [], dispatches: [{ state: "running", acceptedAt: "2026-12-21T19:00:00Z" }] } }).label).toBe("Выполняется");
    expect(manual({ state: "verified" }).label).toBe("Выполнена");
  });

  it("очередь не авторизует платный API и исполнителя вне списка продвинутых", async () => {
    const h = await harness();
    try {
      const { task } = await h.service.submit(h.agent, spec(h.work));
      await expect(h.advanced.dispatch(task.id, h.owner, { executor: "local_route", model: "gpt-x", requestKey: "queue-local-1", mode: "queue" }))
        .rejects.toMatchObject({ code: "NOT_ADVANCED" });
      await expect(h.advanced.dispatch(task.id, h.owner, { executor: "codex_cli", model: "gpt-off", requestKey: "queue-off-1", mode: "queue" }))
        .rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" });
      expect(task.handoff?.dispatches ?? []).toHaveLength(0);
      expect(h.calls).toHaveLength(0);
    } finally { await h.close(); }
  });
});
