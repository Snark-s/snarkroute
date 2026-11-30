import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { AgentTaskService } from "./tasks";
import { AgentOpsStore } from "./store";
import { AgentRegistry } from "./agents";
import { QuotaLedger } from "./quota-ledger";
import { LockManager } from "./locks";
import { ResourceDispatcher } from "./resources";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import type { ExecutorAdapter } from "./executors";
// 30.11.2026: these queue-mechanics tests run agents' tasks on a subscription executor, several Acceptor
// returns and the approach ladder: the legacy behaviour behind SNARK_SIMPLE=0. The default policy: simple-policy.test.ts.
beforeAll(() => { process.env.SNARK_SIMPLE = "0"; });
afterAll(() => { delete process.env.SNARK_SIMPLE; });

// 13.11.2026: the ChatGPT window reopened at 02:03, but tasks waiting for an executor slept their 30-minute recheck.
describe("an executor that comes back wakes the tasks waiting for it", () => {
  it("runs the waiting task right after the probe sees the executor again", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wake-")), store = new AgentOpsStore(join(dir, "data")), work = join(dir, "work");
    await mkdir(work);
    const mode = async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "free", by: "test", setAt: new Date().toISOString() } });
    const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 7) }), agent = registry.mcpClient("wake-test");
    let present = false;
    const codex: ExecutorAdapter = { id: "codex_cli", label: "codex_cli",
      profile: { kinds: ["analysis"], quality: "normal", editsFiles: true, shell: false, pause: "stage_boundary", costTier: "subscription", order: 1, maxContextTokens: 8192 },
      probe: async () => ({ installed: present, authenticated: present ? true : null, detail: present ? "ok" : "Нет разрешённой доступной модели этой роли", source: "test", checkedAt: new Date().toISOString() }),
      resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
      run: vi.fn(async ctx => { await writeFile(join(ctx.workdir!, "result.txt"), "done"); return { ok: true, message: "done" }; }) };
    const dispatcher = new ResourceDispatcher({ mode, ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }),
      telemetry: async () => ({ gpu: { name: "controlled", totalMiB: 16384, usedMiB: 0, freeMiB: 16384, utilizationPercent: 0 }, memory: { totalMiB: 65536, usedMiB: 1000, freeMiB: 64536 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
    const ledger = new QuotaLedger();
    ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "s", usedPercent: 0 }, { id: "week", label: "w", usedPercent: 0 }] });
    const service = new AgentTaskService({ store, registry, ledger, locks: new LockManager(), dispatcher, adapters: [codex], mode, apiUrl: "http://127.0.0.1:4317", worktreeRoot: join(dir, "trees"), tickMs: 25 });
    await service.init();
    try {
      const task = (await service.submit(agent, { goal: "Finish", workspace: work, requirements: { kind: "analysis", quality: "normal" }, permissions: { fileWrite: true, shell: "none", network: false }, checks: [{ type: "file_content", path: "result.txt" }] })).task;
      await vi.waitFor(() => expect(task.state, task.reason).toBe("waiting_executor"), { timeout: 4000 });
      expect(Date.parse(task.nextAttemptAt!)).toBeGreaterThan(Date.now() + 20 * 60_000);
      present = true;
      await service.refreshExecutorProbes(true);
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 4000 });
      expect(codex.run).toHaveBeenCalledTimes(1);
    } finally { service.close(); await service.drain(); await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
});
