import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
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

// T05/T06 of goal g-20261114-7dd125b3: the dispatcher must log a shadow-mode prediction on every real
// attempt, without changing which executor actually runs, so the prediction can later be compared to
// the attempt's own (Acceptor-verified) outcome.
describe("shadow routing recommendation is logged, not acted on", () => {
  it("records a shadow_routing event naming the executor that actually ran", async () => {
    const dir = await mkdtemp(join(tmpdir(), "shadow-routing-")), store = new AgentOpsStore(join(dir, "data")), work = join(dir, "work");
    await mkdir(work);
    const mode = async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "free", by: "test", setAt: new Date().toISOString() } });
    const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 7) }), agent = registry.mcpClient("shadow-routing-test");
    const adapter: ExecutorAdapter = { id: "local_route", label: "local_route",
      profile: { kinds: ["analysis"], quality: "normal", editsFiles: true, shell: false, pause: "stage_boundary", costTier: "local", order: 1, maxContextTokens: 8192 },
      probe: async () => ({ installed: true, authenticated: true, source: "test", checkedAt: new Date().toISOString() }),
      resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
      run: vi.fn(async (ctx): Promise<ExecutorOutcome> => { await writeFile(join(ctx.workdir!, "result.txt"), "done"); return { ok: true, message: "done", externalEffects: "none" }; }) };
    const dispatcher = new ResourceDispatcher({ mode, ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }),
      telemetry: async () => ({ gpu: { name: "controlled", totalMiB: 16384, usedMiB: 0, freeMiB: 16384, utilizationPercent: 0 }, memory: { totalMiB: 65536, usedMiB: 1000, freeMiB: 64536 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
    const service = new AgentTaskService({ store, registry, ledger: new QuotaLedger(), locks: new LockManager(), dispatcher, adapters: [adapter], mode, apiUrl: "http://127.0.0.1:4317", worktreeRoot: join(dir, "trees"), tickMs: 25 });
    await service.init();
    const cleanup = async () => { service.close(); await service.drain(); await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); };
    try {
      const task = (await service.submit(agent, { goal: "Finish", workspace: work, requirements: { kind: "analysis", quality: "normal" }, permissions: { fileWrite: true, shell: "none", network: true }, checks: [{ type: "file_content", path: "result.txt" }] })).task;
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 6000 });
      const events = await store.readEvents(task.id);
      const shadow = events.find(event => event.type === "shadow_routing_recommendation");
      expect(shadow?.data).toMatchObject({ kind: "analysis", actualExecutorId: "local_route", recommendedExecutorId: "local_route", agreesWithActual: true });
      // Still the dispatcher's own decision, not the shadow recommendation: it only logged an agreement here.
      expect(task.executor).toBe("local_route");
    } finally { await cleanup(); }
  });
});
