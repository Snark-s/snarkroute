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
import { ClaudeCodeExecutor } from "./executors";
import { ClaudeCliError, type ClaudeCodeRequest, type ClaudeCodeResult } from "../services/claude-code-cli";
// 30.11.2026: these queue-mechanics tests run agents' tasks on a subscription executor, several Acceptor
// returns and the approach ladder: the legacy behaviour behind SNARK_SIMPLE=0. The default policy: simple-policy.test.ts.
beforeAll(() => { process.env.SNARK_SIMPLE = "0"; });
afterAll(() => { delete process.env.SNARK_SIMPLE; });

// 19.11.2026: Tove's web-research sessions (no shell, web read-only) crashed with exit code 1; being network-permitted
// they froze in unknown_outcome with retries forbidden, although they could not have acted outside the workspace.
describe("a crashed Claude Code session without a shell", () => {
  async function run(shell: "none" | "workspace") {
    const dir = await mkdtemp(join(tmpdir(), "claude-contained-")), store = new AgentOpsStore(join(dir, "data")), work = join(dir, "work");
    await mkdir(work);
    const mode = async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "free", by: "test", setAt: new Date().toISOString() } });
    const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 7) }), agent = registry.mcpClient("claude-contained-test");
    let calls = 0;
    const execute = vi.fn(async (request: ClaudeCodeRequest): Promise<ClaudeCodeResult> => {
      calls += 1;
      if (calls === 1) throw new ClaudeCliError("CLI_ERROR", "Claude Code завершился с ошибкой (код 1).");
      await writeFile(join(request.agent!.workdir, "spec.md"), "# Спецификация\n");
      return { text: "готово", sessionId: "s-2", model: "claude-sonnet-5", usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }, durationMs: 1 };
    });
    const adapter = new ClaudeCodeExecutor({ auth: async () => ({ installed: true, command: "claude", loggedIn: true, subscription: true, checkedAt: new Date().toISOString() }), run: execute });
    const ledger = new QuotaLedger(), later = new Date(Date.now() + 3600_000).toISOString();
    ledger.recordQuotaReport("claude_code", { source: "test", windows: [
      { id: "five_hour", label: "5 ч", usedPercent: 10, resetsAt: later }, { id: "week", label: "Неделя", usedPercent: 10, resetsAt: later }] });
    const dispatcher = new ResourceDispatcher({ mode, ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }),
      telemetry: async () => ({ gpu: { name: "controlled", totalMiB: 16384, usedMiB: 0, freeMiB: 16384, utilizationPercent: 0 }, memory: { totalMiB: 65536, usedMiB: 1000, freeMiB: 64536 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
    const service = new AgentTaskService({ store, registry, ledger, locks: new LockManager(), dispatcher, adapters: [adapter], mode, apiUrl: "http://127.0.0.1:4317", worktreeRoot: join(dir, "trees"), tickMs: 25 });
    await service.init();
    const task = (await service.submit(agent, { goal: "Исследование с источниками", workspace: work, requirements: { kind: "analysis", web: true },
      permissions: { fileWrite: true, shell, network: true }, retry: { delayMs: 10 }, checks: [{ type: "file_content", path: "spec.md" }] })).task;
    const cleanup = async () => { service.close(); await service.drain(); await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); };
    return { task, cleanup };
  }

  it("is retried and accepted instead of parking as unknown_outcome", async () => {
    const { task, cleanup } = await run("none");
    try {
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 10000 });
      expect(task.attempts[0].externalEffects).toBe("none");
    } finally { await cleanup(); }
  }, 20000);

  it("still parks as unknown_outcome when the session had a shell", async () => {
    const { task, cleanup } = await run("workspace");
    try {
      await vi.waitFor(() => expect(task.state, task.reason).toBe("unknown_outcome"), { timeout: 10000 });
    } finally { await cleanup(); }
  }, 20000);
});
