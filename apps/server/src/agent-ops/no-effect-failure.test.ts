import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { AgentTaskService } from "./tasks";
import { AgentOpsStore } from "./store";
import { AgentRegistry } from "./agents";
import { QuotaLedger } from "./quota-ledger";
import { LockManager } from "./locks";
import { ResourceDispatcher } from "./resources";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import type { ExecutorAdapter, ExecutorOutcome } from "./executors";

// 14–18.11.2026: Tove's network-permitted tasks failed in Jabberwock with only refused fs.read calls. With no
// declared effects they parked as unknown_outcome; Tove read that as "still running" and nobody could close them.
describe("a network-permitted task whose failed attempt proved no external effects", () => {
  async function run(proof: boolean) {
    const dir = await mkdtemp(join(tmpdir(), "no-effect-")), store = new AgentOpsStore(join(dir, "data")), work = join(dir, "work");
    await mkdir(work);
    const mode = async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "free", by: "test", setAt: new Date().toISOString() } });
    const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 7) }), agent = registry.mcpClient("no-effect-test");
    let runs = 0;
    const adapter: ExecutorAdapter = { id: "local_route", label: "local_route",
      profile: { kinds: ["analysis"], quality: "normal", editsFiles: true, shell: false, pause: "stage_boundary", costTier: "local", order: 1, maxContextTokens: 8192 },
      probe: async () => ({ installed: true, authenticated: true, source: "test", checkedAt: new Date().toISOString() }),
      resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
      run: vi.fn(async (ctx): Promise<ExecutorOutcome> => {
        runs += 1;
        if (runs === 1) return { ok: false, failureClass: "process", message: "route stopped", ...(proof ? { externalEffects: "none" as const } : {}) };
        await writeFile(join(ctx.workdir!, "result.txt"), "done"); return { ok: true, message: "done", externalEffects: "none" };
      }) };
    const dispatcher = new ResourceDispatcher({ mode, ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }),
      telemetry: async () => ({ gpu: { name: "controlled", totalMiB: 16384, usedMiB: 0, freeMiB: 16384, utilizationPercent: 0 }, memory: { totalMiB: 65536, usedMiB: 1000, freeMiB: 64536 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
    const service = new AgentTaskService({ store, registry, ledger: new QuotaLedger(), locks: new LockManager(), dispatcher, adapters: [adapter], mode, apiUrl: "http://127.0.0.1:4317", worktreeRoot: join(dir, "trees"), tickMs: 25 });
    await service.init();
    const cleanup = async () => { service.close(); await service.drain(); await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); };
    const task = (await service.submit(agent, { goal: "Finish", workspace: work, requirements: { kind: "analysis", quality: "normal" }, permissions: { fileWrite: true, shell: "none", network: true }, checks: [{ type: "file_content", path: "result.txt" }] })).task;
    return { task, cleanup };
  }

  it("continues instead of parking as unknown_outcome", async () => {
    const { task, cleanup } = await run(true);
    try {
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 6000 });
      expect(task.attempts[0].externalEffects).toBe("none");
    } finally { await cleanup(); }
  });

  it("still parks as unknown_outcome without the executor's proof", async () => {
    const { task, cleanup } = await run(false);
    try {
      await vi.waitFor(() => expect(task.state, task.reason).toBe("unknown_outcome"), { timeout: 6000 });
    } finally { await cleanup(); }
  });
});
