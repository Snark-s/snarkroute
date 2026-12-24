import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { preparedTaskSpec } from "../routes/advanced-dispatch";
import { evidenceText } from "./acceptor";
import { AgentRegistry } from "./agents";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import type { ExecutorAdapter } from "./executors";
import { IntegrationService } from "./integration";
import { LockManager } from "./locks";
import { QuotaLedger } from "./quota-ledger";
import { ResourceDispatcher } from "./resources";
import { AgentOpsStore } from "./store";
import { AgentTaskService } from "./tasks";
import { taskView } from "./task-view";
import type { AgentTask } from "./types";

/**
 * The owner's control scenario of 22 December 2026, on a real git repository, real worktrees, store and checks.
 * Executors, the reviewing model and dependency installation are controlled: no model runs and no quota is spent.
 */
const put = async (root: string, path: string, text: string) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

it("runs a mixed queue through restart, reordering, quota, a missing model, missing dependencies and an unknown outcome", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cycle-")), repo = join(dir, "repo");
  await put(repo, "app/package.json", '{"name":"app"}'); await put(repo, "app/base.mjs", "export const base = 1;\n"); await put(repo, ".gitignore", "node_modules\n");
  git(repo, "init", "-q", "-b", "main"); for (const [key, value] of [["user.name", "t"], ["user.email", "t@t"], ["core.autocrlf", "false"]]) git(repo, "config", key!, value!);
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  const runs: string[] = [], seenBase: Record<string, boolean> = {}, notices: string[] = [], finished: Array<{ done: string[]; waiting: string[] }> = [];
  const offline = new Set(["model-b"]);
  const prepares = new Map<string, number>();
  let hold: Promise<void> | undefined, release = () => undefined as void;
  const adapter = (id: string): ExecutorAdapter => ({ id, label: id, profile: { kinds: ["code_edit", "analysis"], quality: "high", editsFiles: true, shell: true, pause: "none", costTier: "subscription", order: 1, maxContextTokens: 200_000 },
    probe: async () => ({ installed: true, authenticated: true, source: "test", checkedAt: new Date().toISOString() }), resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
    run: async (ctx: { task: AgentTask; workdir?: string; model?: string; onSession?: (id: string, model?: string) => void }) => {
      const name = ctx.task.title; runs.push(name); ctx.onSession?.("s-" + name, ctx.model);
      if (name === "Unknown") await hold;
      seenBase[name] = await readFile(join(ctx.workdir!, "app/A.mjs")).then(() => true, () => false);
      await put(ctx.workdir!, `app/${name}.mjs`, `export const value = "${name}";\n`);
      if (name === "Deps") { await put(ctx.workdir!, "app/tsconfig.json", "{}"); await put(ctx.workdir!, "app/deps.ts", "export const a = 1;\n"); }
      return { ok: true, message: "готово", model: ctx.model };
    } }) as unknown as ExecutorAdapter;
  const ledger = new QuotaLedger();
  const quota = (used: number) => ledger.recordQuotaReport("claude_code", { source: "fixture", windows: [{ id: "five_hour", label: "5 часов", usedPercent: used, ...(used >= 100 ? { resetsAt: new Date(Date.now() + 3_600_000).toISOString() } : {}) }, { id: "week", label: "неделя", usedPercent: 10 }] });
  quota(100);
  let free = false;
  const mode = async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: free ? "free" : "owner_busy", by: "test", setAt: new Date().toISOString() } });
  const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 7) }), owner = registry.owner("workshop"), agent = registry.mcpClient("chatgpt-test");

  const start = async () => {
    const store = new AgentOpsStore(join(dir, "data"));
    const dispatcher = new ResourceDispatcher({ mode, ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }),
      telemetry: async () => ({ gpu: { name: "t", totalMiB: 16384, usedMiB: 0, freeMiB: 16384, utilizationPercent: 0 }, memory: { totalMiB: 65536, usedMiB: 1000, freeMiB: 64536 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
    const service = new AgentTaskService({ store, registry, ledger, locks: new LockManager(), dispatcher, adapters: [adapter("codex_cli"), adapter("claude_code")], mode, apiUrl: "http://127.0.0.1:1", worktreeRoot: join(dir, "trees"), tickMs: 25,
      validateManualDispatch: async request => offline.has(request.model) ? `Модель ${request.model} сейчас недоступна.` : undefined,
      onNotice: (task, notice) => { notices.push(`${task.title}|${notice.title}`); }, onQueueFinished: summary => { finished.push(summary); },
      // The first preparation of the copy without node_modules fails, the second one succeeds.
      prepareProof: async folder => { const n = (prepares.get(folder) ?? 0) + 1; prepares.set(folder, n); if (n === 1) return { ok: false, needsNetwork: false, detail: "нет node_modules" }; await put(folder, "node_modules/typescript/bin/tsc", ""); return { ok: true, detail: "готово" }; },
      reviewer: { review: async input => ({ status: "reviewed", reviewer: { executor: "test", level: "local" }, review: { decision: "accept", reason: "Изменение прочитано", nextStep: "—",
        criteria: input.task.contract!.criteria.map(c => ({ criterionId: c.id, status: "confirmed" as const, reason: "видно в изменении", evidenceIds: input.evidence.filter(e => e.criterionId === c.id && e.ok && evidenceText(e, input.evidence)?.trim()).map(e => e.id) })) } }) } });
    await service.init(); await service.refreshExecutorProbes(true);
    const integration = new IntegrationService({ folder: join(dir, "integration"), get: id => service.get(id)!, record: (task, state, message) => service.recordIntegration(task, state, message), prepare: async () => ({ ok: true, detail: "" }) });
    return { store, service, integration, stop: async () => { service.close(); await service.drain(); await store.flush(); } };
  };
  let live = await start();
  const add = async (title: string, extra: Record<string, unknown> = {}) => (await live.service.submit(agent, { ...preparedTaskSpec({ title, summary: title, prompt: "ПРОМПТ " + title, doneCriteria: [`есть файл ${title}`] }), workspace: repo, isolation: "worktree", ...extra })).task.id;
  const queue = (id: string, executor = "codex_cli", model = "model-a") => live.service.startDispatch(id, owner, { executor, model, requestKey: "queue-" + id, mode: "queue" });
  const task = (id: string) => live.service.get(id)!;
  const until = (id: string, status: string, ms = 60_000) => vi.waitFor(() => { const v = taskView(task(id)); expect(v.status, `${v.stage}: ${v.reason}`).toBe(status); }, { timeout: ms, interval: 50 });
  try {
    // Everything is on pause while the owner arranges it, exactly like a morning list.
    const [a, b] = [await add("A"), await add("B")];
    const c = await add("C", { after: [a] }), quotaTask = await add("Quota"), modelTask = await add("Model"), deps = await add("Deps"), unknown = await add("Unknown");
    offline.add("model-a");
    for (const id of [a, b, c, deps]) await queue(id);
    await queue(quotaTask, "claude_code"); await queue(modelTask, "codex_cli", "model-b");
    // The owner puts B before A; the order survives the restart.
    await live.service.foremanAction(owner, { action: "rank", ids: [b, a, deps, c, modelTask, quotaTask], requestKey: "order-1" });
    await live.stop(); live = await start();
    expect(live.service.handoffView(task(b)).queue?.position).toBe(1);
    expect(live.service.handoffView(task(a)).queue?.position).toBe(2);
    expect(runs).toEqual([]);
    offline.delete("model-a"); live.service.kick();

    await until(b, "decision"); await until(a, "decision"); await until(deps, "decision");
    // One slot: the owner's order must hold, a refused start must not let a less important task overtake.
    expect(runs.slice(0, 3)).toEqual(["B", "A", "Deps"]);
    expect(taskView(task(a)).action.kind).toBe("integrate");
    expect(prepares.size).toBe(1); expect([...prepares.values()][0]).toBe(2);
    // Blocked ones wait with an exact reason and do not hold the rest.
    expect(taskView(task(quotaTask))).toMatchObject({ status: "queued", automatic: true, needsOwner: false }); expect(task(quotaTask).reason).toMatch(/квота|лимит/i);
    expect(task(modelTask).reason).toContain("model-b сейчас недоступна"); expect(task(modelTask).handoff!.dispatches[0]!.model).toBe("model-b");
    // Accepted but still lying in A's own copy is not a finished dependency.
    expect(task(c).reason).toContain("перенесут в Мастерскую"); expect(runs).not.toContain("C");
    await live.integration.start(a, owner); await live.integration.drain();
    expect(task(a).integration, task(a).integration?.reason).toMatchObject({ state: "applied", running: "confirmed" });
    expect(await readFile(join(repo, "app/A.mjs"), "utf8")).toContain('"A"');
    await until(a, "done"); await until(c, "decision"); expect(seenBase.C).toBe(true);

    // The next integration is checked against a main branch that has moved on, and an owner's unfinished edit is never overwritten.
    await put(repo, "app/B.mjs", "черновик владельца\n");
    await live.integration.start(b, owner); await live.integration.drain();
    expect(task(b).integration?.state).toBe("blocked"); expect(await readFile(join(repo, "app/B.mjs"), "utf8")).toBe("черновик владельца\n");
    await rm(join(repo, "app/B.mjs"));
    await live.integration.start(b, owner); await live.integration.drain(); expect(task(b).integration?.state).toBe("applied");

    // Quota returns, the model returns: both start without anyone pressing anything.
    quota(0); offline.delete("model-b"); live.service.kick();
    await until(quotaTask, "decision"); await until(modelTask, "decision");
    expect(task(modelTask).attempts[0]).toMatchObject({ executor: "codex_cli", requestedModel: "model-b" });

    await vi.waitFor(() => expect(finished).toHaveLength(1), { timeout: 5000 });
    // The owner changes their mind: the saved authorization is dropped and the executor is never called.
    const dropped = await add("Dropped"); await queue(dropped);
    expect(task(dropped).handoff!.dispatches).toHaveLength(1);
    await live.service.cancel(dropped, owner, "Больше не нужна");
    expect(task(dropped).state).toBe("cancelled");
    expect(task(dropped).handoff!.dispatches[0]!.attemptN).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(runs).not.toContain("Dropped");

    // «На ночь»: waits in the same queue for the computer to be free, then starts by itself.
    const night = await add("Night", { runWhen: "computer_free" }); await queue(night);
    await vi.waitFor(() => expect(task(night).reason).toContain("Компьютер свободен"), { timeout: 5000 });
    expect(taskView(task(night))).toMatchObject({ status: "queued", automatic: true }); expect(runs).not.toContain("Night");
    free = true; live.service.kick(); await until(night, "decision"); free = false;
    // SnarkRoute dies in the middle of a run whose process id was never confirmed.
    hold = new Promise(resolve => { release = resolve; });
    await queue(unknown); await vi.waitFor(() => expect(runs).toContain("Unknown"), { timeout: 40_000 });
    const saved = structuredClone(task(unknown));
    release(); await live.stop();
    saved.state = "running"; saved.attempts[0]!.endedAt = undefined; saved.attempts[0]!.outcome = undefined; saved.attempts[0]!.pid = 999_999_9; saved.result = undefined;
    const store = new AgentOpsStore(join(dir, "data")); await store.saveTask(saved); await store.flush();
    const before = runs.length; live = await start();
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect(runs.length).toBe(before);
    // The interrupted run is settled by its saved result: checked independently, never executed a second time.
    await until(unknown, "decision"); expect(task(unknown).state).toBe("verified");
    expect(task(unknown).attempts).toHaveLength(1);

    // Every task ran exactly once, and each episode reached the owner once.
    expect([...runs].sort()).toEqual(["A", "B", "C", "Deps", "Model", "Night", "Quota", "Unknown"]);
    expect(new Set(notices).size).toBeGreaterThan(5);
    expect(notices.filter(item => item === "A|Результат проверен")).toHaveLength(1); expect(notices.filter(item => item === "A|Готово")).toHaveLength(1);
    // One summary for the six tasks queued together, although the server restarted after they had been queued.
    expect([...finished[0]!.done].sort()).toEqual(["A", "B", "C", "Deps", "Model", "Quota"]);
    // The night task and the interrupted one may or may not share the next queue; nobody is reported twice.
    const reported = finished.flatMap(summary => [...summary.done, ...summary.waiting]); expect(new Set(reported).size).toBe(reported.length);
  } finally { release(); await live.stop(); await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(() => undefined); }
}, 170_000);
