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
import type { ClaudeCodeRequest, ClaudeCodeResult } from "../services/claude-code-cli";
// 30.11.2026: these queue-mechanics tests run agents' tasks on a subscription executor, several Acceptor
// returns and the approach ladder: the legacy behaviour behind SNARK_SIMPLE=0. The default policy: simple-policy.test.ts.
beforeAll(() => { process.env.SNARK_SIMPLE = "0"; });
afterAll(() => { delete process.env.SNARK_SIMPLE; });

// 19.11.2026: four of Tove's web-research tasks hit Claude Code's --max-turns 8. The CLI stopped cleanly between
// turns (exit code 1, empty result), SnarkRoute read a crash, and the network-permitted tasks froze in unknown_outcome
// although one of them had already written its deliverable.
describe("a Claude Code session that stopped at its turn limit", () => {
  it("is checked by the Acceptor instead of parking as unknown_outcome", async () => {
    const dir = await mkdtemp(join(tmpdir(), "max-turns-")), store = new AgentOpsStore(join(dir, "data")), work = join(dir, "work");
    await mkdir(work);
    const mode = async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "free", by: "test", setAt: new Date().toISOString() } });
    const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 7) }), agent = registry.mcpClient("max-turns-test");
    const turns: number[] = [];
    const run = vi.fn(async (request: ClaudeCodeRequest): Promise<ClaudeCodeResult> => {
      turns.push(request.agent?.maxTurns ?? 0);
      await writeFile(join(request.agent!.workdir, "spec.md"), "# Спецификация\n\nИсточники: https://example.org (2026-11-19)\n");
      return { text: "", sessionId: "s-1", model: "claude-sonnet-5", usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }, durationMs: 1, numTurns: 8, stopReason: "max_turns", maxTurnsReached: true };
    });
    const adapter = new ClaudeCodeExecutor({ auth: async () => ({ installed: true, command: "claude", loggedIn: true, subscription: true, checkedAt: new Date().toISOString() }), run });
    const dispatcher = new ResourceDispatcher({ mode, ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }),
      telemetry: async () => ({ gpu: { name: "controlled", totalMiB: 16384, usedMiB: 0, freeMiB: 16384, utilizationPercent: 0 }, memory: { totalMiB: 65536, usedMiB: 1000, freeMiB: 64536 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
    const ledger = new QuotaLedger(), later = new Date(Date.now() + 3600_000).toISOString();
    ledger.recordQuotaReport("claude_code", { source: "test", windows: [
      { id: "five_hour", label: "5 ч", usedPercent: 10, resetsAt: later }, { id: "week", label: "Неделя", usedPercent: 10, resetsAt: later }] });
    const service = new AgentTaskService({ store, registry, ledger, locks: new LockManager(), dispatcher, adapters: [adapter], mode, apiUrl: "http://127.0.0.1:4317", worktreeRoot: join(dir, "trees"), tickMs: 25 });
    await service.init();
    try {
      const task = (await service.submit(agent, { goal: "Исследование с источниками", workspace: work, requirements: { kind: "analysis", web: true },
        permissions: { fileWrite: true, shell: "none", network: true }, budget: { maxTurns: 8 }, checks: [{ type: "file_content", path: "spec.md" }] })).task;
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 6000 });
      expect(task.attempts[0].outcome).not.toBe("failed");
      expect(turns).toEqual([8]);
    } finally {
      service.close(); await service.drain(); await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30_000);
});
