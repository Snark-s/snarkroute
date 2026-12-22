import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AgentRegistry } from "./agents";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import type { ExecutorAdapter, ExecutorRunContext, ExecutorOutcome } from "./executors";
import { LockManager } from "./locks";
import { QuotaLedger } from "./quota-ledger";
import { ResourceDispatcher } from "./resources";
import { AgentOpsStore } from "./store";
import { AgentTaskService } from "./tasks";

// The worst moment of any outside action: the other side did it and the line broke before the answer came back.
// A real HTTP server counts what really reached it; the queue, its journal, its files and its restart are the real ones.
async function outside() {
  const state = { posts: 0, published: false, reachable: true };
  const server = createServer((request, response) => {
    if (request.method === "POST") { state.posts += 1; state.published = true; request.socket.destroy(); return; }
    if (!state.reachable) { request.socket.destroy(); return; }
    response.end(state.published ? "Опубликовано" : "Пусто");
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return { state, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/post`, close: async () => { server.closeAllConnections(); server.close(); await once(server, "close"); } };
}

async function queue(dir: string, run: (context: ExecutorRunContext, service: () => AgentTaskService) => Promise<ExecutorOutcome>) {
  const store = new AgentOpsStore(join(dir, "data")), registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 7) });
  const mode = async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "free", by: "test", setAt: new Date().toISOString() } });
  let service!: AgentTaskService;
  const adapter: ExecutorAdapter = { id: "local_route", label: "Исполнитель", profile: { kinds: ["analysis"], quality: "normal", editsFiles: true, shell: false, pause: "stage_boundary", costTier: "local", order: 1, maxContextTokens: 8192 },
    probe: async () => ({ installed: true, authenticated: true, source: "test", checkedAt: new Date().toISOString() }), resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }), run: context => run(context, () => service) };
  const dispatcher = new ResourceDispatcher({ mode, ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }),
    telemetry: async () => ({ gpu: { name: "controlled", totalMiB: 16384, usedMiB: 0, freeMiB: 16384, utilizationPercent: 0 }, memory: { totalMiB: 65536, usedMiB: 1000, freeMiB: 64536 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
  service = new AgentTaskService({ store, registry, ledger: new QuotaLedger(), locks: new LockManager(), dispatcher, adapters: [adapter], mode, apiUrl: "http://127.0.0.1:4317", worktreeRoot: join(dir, "trees"), tickMs: 25 });
  await service.init();
  return { service, registry, store, stop: async () => { service.close(); await service.drain(); await store.flush(); } };
}
const spec = (work: string, url: string) => ({ goal: "Опубликовать запись", workspace: work, requirements: { kind: "analysis" as const, quality: "normal" as const }, permissions: { fileWrite: true, shell: "none" as const, network: true },
  checks: [{ type: "http" as const, url, text: "Опубликовано" }, { type: "file_content" as const, path: "report.txt" }], effects: [{ key: "publish", description: "Публикация", check: { type: "http" as const, url, text: "Опубликовано" } }] });

describe("the line breaks after an outside action succeeded", () => {
  const act = (sent: { refused: number }) => async (context: ExecutorRunContext, service: () => AgentTaskService): Promise<ExecutorOutcome> => {
    const url = (context.task.spec.effects![0].check as { url: string }).url;
    const permit = await service().effect(context.task.id, currentOwner, "publish", "begin");
    if (!permit.execute) { sent.refused += 1; await writeFile(join(context.workdir!, "report.txt"), "готово"); return { ok: true, message: "Публикация уже подтверждена, отчёт записан" }; }
    try { await fetch(url, { method: "POST" }); return { ok: true, message: "отправлено" }; }
    catch { return { ok: false, failureClass: "process", message: "Соединение оборвалось до ответа" }; }
  };
  let currentOwner: ReturnType<AgentRegistry["owner"]>;

  it("asks the other side what happened, confirms the action and never sends it twice", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lost-line-")), work = join(dir, "work"), site = await outside(), sent = { refused: 0 };
    await mkdir(work);
    const q = await queue(dir, act(sent)); currentOwner = q.registry.owner();
    try {
      const { task } = await q.service.submit(q.registry.owner(), spec(work, site.url));
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 10_000 });
      expect(site.state.posts).toBe(1);
      expect(task.attempts.map(attempt => attempt.outcome)).toEqual(["failed", "succeeded"]);
      expect(sent.refused).toBe(1);
      expect(task.effects).toMatchObject([{ key: "publish", state: "confirmed" }]);
      const journal = (await q.service.eventHistory(task.id)).events;
      expect(journal.find(event => event.type === "effect_checked")?.message).toContain("подтверждено проверкой, повторять не буду");
      expect(journal.every(event => event.message.trim())).toBe(true);
    } finally { await q.stop(); await site.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, 20_000);

  it("holds the task while the other side is unreachable, through a restart too, and goes on when it answers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lost-line-")), work = join(dir, "work"), site = await outside(), sent = { refused: 0 };
    await mkdir(work); site.state.reachable = false;
    let q = await queue(dir, act(sent)); currentOwner = q.registry.owner();
    try {
      const { task } = await q.service.submit(q.registry.owner(), spec(work, site.url));
      await vi.waitFor(() => expect(task.state, task.reason).toBe("unknown_outcome"), { timeout: 10_000 });
      expect(task.effects).toMatchObject([{ state: "unknown" }]);
      expect((await q.service.eventHistory(task.id)).events.find(event => event.type === "effect_checked")?.message).toContain("повтор запрещён до выяснения");
      await q.stop();
      q = await queue(dir, act(sent)); currentOwner = q.registry.owner();
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(q.service.get(task.id)!.state).toBe("unknown_outcome");
      expect(site.state.posts).toBe(1);
      site.state.reachable = true;
      await q.service.effect(task.id, q.registry.owner(), "publish", "reconcile");
      expect(q.service.get(task.id)!.effects).toMatchObject([{ state: "confirmed" }]);
      await q.service.resolve(task.id, q.registry.owner(), "continue", "Публикация подтверждена, закончить отчёт");
      await vi.waitFor(() => expect(q.service.get(task.id)!.state, q.service.get(task.id)!.reason).toBe("verified"), { timeout: 10_000 });
      expect(site.state.posts).toBe(1);
    } finally { await q.stop(); await site.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, 30_000);
});

describe("a task that looks stuck", () => {
  it("is judged by the real process: alive means waiting without a second start, gone means going on", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stuck-")), work = join(dir, "work"); await mkdir(work);
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", windowsHide: true });
    await once(child, "spawn");
    let runs = 0;
    const run = async (context: ExecutorRunContext): Promise<ExecutorOutcome> => { runs += 1; await writeFile(join(context.workdir!, "report.txt"), "готово"); return { ok: true, message: "готово" }; };
    let q = await queue(dir, run);
    try {
      const { task } = await q.service.submit(q.registry.owner(), { goal: "Записать отчёт", workspace: work, requirements: { kind: "analysis", quality: "normal" }, permissions: { fileWrite: true, shell: "none" }, checks: [{ type: "file_content", path: "report.txt" }] });
      await q.service.pause(task.id, q.registry.owner()); await q.stop();
      const before = runs; // the pause may come after the first run has already begun
      await rm(join(work, "report.txt"), { force: true });
      Object.assign(task, { state: "running", executor: "local_route", pauseRequestedAt: undefined, reviewPending: undefined, reviews: [], attempts: [{ n: 1, executor: "local_route", startedAt: new Date().toISOString(), pid: child.pid }] });
      await q.store.saveTask(task); await q.store.flush();
      q = await queue(dir, run);
      const seen = () => q.service.get(task.id)!;
      expect(seen()).toMatchObject({ state: "unknown_outcome", reason: expect.stringContaining(`процесс ${child.pid} ещё работает`) });
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(seen().state).toBe("unknown_outcome"); expect(runs).toBe(before);
      child.kill(); await once(child, "exit");
      await vi.waitFor(() => expect(seen().state, seen().reason).toBe("verified"), { timeout: 20_000, interval: 100 });
      expect(runs).toBe(before + 1);
    } finally { if (child.exitCode === null && !child.killed) child.kill(); await q.stop(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, 40_000);

  it("changes the approach when one error repeats, though the files differ each time", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stuck-")), work = join(dir, "work"); await mkdir(work);
    let runs = 0;
    const q = await queue(dir, async context => { runs += 1; await writeFile(join(context.workdir!, "log.txt"), `строка ${runs}`); return { ok: false, failureClass: "process", message: `Модель упала на шаге ${runs}`, externalEffects: "none" }; });
    try {
      const { task } = await q.service.submit(q.registry.owner(), { goal: "Записать отчёт", workspace: work, requirements: { kind: "analysis", quality: "normal" }, permissions: { fileWrite: true, shell: "none" }, checks: [{ type: "file_content", path: "report.txt" }], retry: { maxAttempts: 8, maxStrategies: 2, delayMs: 10 } });
      await vi.waitFor(() => expect(task.reviews?.some(review => review.decision === "change_approach"), task.reason).toBe(true), { timeout: 15_000 });
      const failed = task.reviews!.filter(review => review.decision === "continue"), turned = task.reviews!.find(review => review.decision === "change_approach")!;
      expect(new Set(failed.slice(0, 2).map(review => review.failureSignature)).size).toBe(1);
      expect(new Set(failed.slice(0, 2).map(review => review.resultFingerprint)).size).toBe(2);
      expect(turned.attempt).toBe(2);
      expect(turned.nextStep).toContain("Не повторять прежние действия");
      // The other approach fails the same way: the task ends with a diagnosis, not with a question to the owner.
      await vi.waitFor(() => expect(task.state, task.reason).toBe("failed"), { timeout: 15_000 });
      expect(runs).toBe(4);
      expect(task.ownerReason).toBeUndefined();
      expect((await q.service.eventHistory(task.id)).events.every(event => event.message.trim())).toBe(true);
    } finally { await q.stop(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, 30_000);
});
