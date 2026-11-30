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

// 17–18.11.2026: one 403 from Claude Code excluded it from the FL.ru task "until further notice"; the login was fine
// again minutes later, Codex was held by the owner's weekly reserve, and the task waited for a day.
describe("an executor excluded after a login failure returns once its login is back", () => {
  it("runs on the recovered executor instead of waiting", async () => {
    const dir = await mkdtemp(join(tmpdir(), "auth-recovery-")), store = new AgentOpsStore(join(dir, "data")), work = join(dir, "work");
    await mkdir(work);
    const mode = async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "free", by: "test", setAt: new Date().toISOString() } });
    const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 7) }), agent = registry.mcpClient("auth-recovery-test");
    const adapter = (id: string, order: number): ExecutorAdapter => ({ id, label: id,
      profile: { kinds: ["analysis"], quality: "normal", editsFiles: true, shell: false, pause: "stage_boundary", costTier: "subscription", order, maxContextTokens: 8192 },
      probe: async () => ({ installed: true, authenticated: true, source: "test", checkedAt: new Date().toISOString() }),
      resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
      run: vi.fn(async ctx => { await writeFile(join(ctx.workdir!, "result.txt"), id); return { ok: true, message: "done" }; }) });
    const codex = adapter("codex_cli", 1), claude = adapter("claude_code", 2);
    const dispatcher = new ResourceDispatcher({ mode, ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }),
      telemetry: async () => ({ gpu: { name: "controlled", totalMiB: 16384, usedMiB: 0, freeMiB: 16384, utilizationPercent: 0 }, memory: { totalMiB: 65536, usedMiB: 1000, freeMiB: 64536 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
    const ledger = new QuotaLedger();
    const quota = (id: string, usedPercent: number) => ledger.recordQuotaReport(id, { source: "controlled fixture", windows: [{ id: "five_hour", label: "session", usedPercent }, { id: "week", label: "week", usedPercent: 0 }] });
    quota("codex_cli", 100); quota("claude_code", 100);
    const service = new AgentTaskService({ store, registry, ledger, locks: new LockManager(), dispatcher, adapters: [codex, claude], mode, apiUrl: "http://127.0.0.1:4317", worktreeRoot: join(dir, "trees"), tickMs: 25 });
    await service.init();
    try {
      const task = (await service.submit(agent, { goal: "Finish", workspace: work, requirements: { kind: "analysis", quality: "normal" }, permissions: { fileWrite: true, shell: "none", network: false }, checks: [{ type: "file_content", path: "result.txt" }] })).task;
      await vi.waitFor(() => expect(task.state, task.reason).toBe("waiting_executor"), { timeout: 4000 });
      task.excludedExecutors.claude_code = "ошибка авторизации в попытке 2";
      quota("claude_code", 0);
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 4000 });
      expect(task.executor).toBe("claude_code");
      expect(codex.run).not.toHaveBeenCalled();
    } finally { service.close(); await service.drain(); await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });

  it("pauses the executor after a login failure so a fresh probe does not retry it every minute", () => {
    let now = Date.parse("2026-11-17T14:21:26Z");
    const ledger = new QuotaLedger({ now: () => now });
    ledger.recordFailure("claude_code", { class: "auth", message: "Failed to authenticate. API Error: 403", source: "test" });
    ledger.recordAuth("claude_code", "ok", "probe");
    expect(ledger.view("claude_code").nextAttemptAt).toBe(new Date(now + 15 * 60_000).toISOString());
    expect(ledger.availability("claude_code", "local").usable).toBe(false);
    now += 16 * 60_000;
    expect(ledger.availability("claude_code", "local").usable).toBe(true);
  });
});
