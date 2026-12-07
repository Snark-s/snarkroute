/**
 * T05/T06 of the self-learning model selection goal ("Самообучающийся выбор моделей"),
 * run once on real (not mocked-away) `AgentTaskService` behaviour instead of only being
 * described in prose: submits several text tasks to the real dispatcher with two
 * executors standing in for the goal's own example pair — a free local model (Nemotron,
 * via local_route) and a paid subscription model (Claude Opus, via claude_code) — lets
 * the real router/dispatcher pick who runs each task, then reads back:
 *   - the real `shadow_routing_recommendation` events the dispatcher already writes
 *     next to every attempt (tasks.ts recordShadowRecommendation, point 3);
 *   - the real `summarizeExecutorPerformance` / `modelPerformanceReport` /
 *     `modelPerformanceLines` output built only from this run's own task journal
 *     (executor-performance.ts, points 1/2/4/6) — no parallel registry.
 *
 * The two "executors" are in-process fakes (same shape as agent-ops.test.ts's
 * FakeExecutor): no network call, no GPU/subscription quota spent, safe to run
 * repeatedly. What is real: the AgentTaskService, the router, the resource
 * dispatcher, the task store and its event log, and the executor-performance
 * functions — the same code path production tasks go through.
 *
 *   pnpm --filter @snarkroute/server exec tsx scripts/model-performance-shadow-report.ts
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRegistry } from "../src/agent-ops/agents";
import { defaultComputerModeState, effectiveComputerMode } from "../src/agent-ops/computer-mode";
import { modelPerformanceLines, modelPerformanceReport, summarizeExecutorPerformance } from "../src/agent-ops/executor-performance";
import type { ExecutorAdapter, ExecutorOutcome, ExecutorProfile, ExecutorRunContext } from "../src/agent-ops/executors";
import { LockManager } from "../src/agent-ops/locks";
import { QuotaLedger } from "../src/agent-ops/quota-ledger";
import { ResourceDispatcher, type Telemetry } from "../src/agent-ops/resources";
import { AgentOpsStore } from "../src/agent-ops/store";
import { AgentTaskService } from "../src/agent-ops/tasks";
import type { TaskSpec } from "../src/agent-ops/types";

const GiB = 1024;
const telemetry = (): Telemetry => ({
  gpu: { name: "RTX", totalMiB: 16 * GiB, usedMiB: 2 * GiB, freeMiB: 14 * GiB, utilizationPercent: 5 },
  memory: { totalMiB: 64 * GiB, usedMiB: 16 * GiB, freeMiB: 48 * GiB }, cpuCount: 16, capturedAt: new Date().toISOString()
});

class FakeExecutor implements ExecutorAdapter {
  runs = 0;
  constructor(readonly id: string, readonly label: string, readonly profile: ExecutorProfile, private readonly model: string, private readonly heavy = false) {}
  async probe() { return { installed: true, authenticated: true as boolean | null, checkedAt: new Date().toISOString(), source: "fake", runtimeId: this.heavy ? "ollama" : undefined }; }
  resourceRequest() { return this.heavy ? { class: "heavy" as const, runtimeId: "ollama", vramMiB: 6 * GiB } : { class: "light" as const, cpuSlots: 1 }; }
  async run(_context: ExecutorRunContext): Promise<ExecutorOutcome> {
    this.runs += 1;
    return { ok: true, message: "ok", summary: `${this.id} отвечает (имитация модели ${this.model})`, model: this.model };
  }
}

// Goal text names Nemotron, Claude Opus and Astra Pro by example; local_route in production
// really does run NVIDIA Nemotron through the NIM provider (see providers/nvidia-nim.ts).
const nemotron = new FakeExecutor("local_route", "Локальный маршрут (ai.text)",
  { kinds: ["text", "analysis"], editsFiles: false, shell: false, maxContextTokens: 8192, quality: "normal", pause: "stage_boundary", costTier: "local", order: 0 },
  "nvidia/nemotron-3-ultra-550b-a55b", true);
const opus = new FakeExecutor("claude_code", "Claude Code (подписка)",
  { kinds: ["code_edit", "code_review", "analysis", "text"], editsFiles: true, shell: true, maxContextTokens: 200_000, quality: "high", pause: "none", costTier: "subscription", order: 2 },
  "claude-opus-4-1");

async function main() {
  const directory = await mkdtemp(join(tmpdir(), "model-perf-shadow-"));
  try {
    const store = new AgentOpsStore(join(directory, "data"));
    const mode = async () => effectiveComputerMode(defaultComputerModeState());
    const ledger = new QuotaLedger();
    ledger.limits.subscriptionUsageCapPercent = {}; // demonstration run, not a quota regression test
    const locks = new LockManager();
    let tasksRef: AgentTaskService | undefined;
    const dispatcher = new ResourceDispatcher({
      telemetry: async () => telemetry(), mode,
      ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }),
      stillActive: async lease => { const task = tasksRef?.get(lease.holder); return Boolean(task && task.state === "running"); }
    });
    const registry = new AgentRegistry([directory], { secret: Buffer.alloc(32, 7) });
    const service = new AgentTaskService({
      store, registry, ledger, locks, dispatcher, adapters: [nemotron, opus], mode,
      apiUrl: "http://127.0.0.1:1", worktreeRoot: join(directory, "worktrees"), tickMs: 60_000
    });
    tasksRef = service;
    await service.init();
    const agent = registry.mcpClient("model-performance-shadow-report");

    // A "command" check needs no workspace and always passes deterministically, so the
    // contract review is machine-only (acceptor.ts contractFor): no network/model call,
    // and local_route (which cannot edit files) stays a fair, suitable candidate.
    const noopCheck: TaskSpec["checks"] = [{ type: "command", command: process.execPath, args: ["-e", "process.exit(0)"] }];
    const spec = (executor: string | undefined, n: number): TaskSpec => ({
      title: `Текстовая задача #${n}`,
      goal: `Кратко перескажи абзац #${n} (имитация реального текстового поручения для отчёта по моделям).`,
      requirements: { kind: "text", quality: "normal" },
      executor,
      checks: noopCheck,
      budget: { wallMinutes: 5, maxTurns: 5 },
      idempotencyKey: `model-perf-shadow-${executor ?? "auto"}-${n}-${Date.now()}`
    });

    async function until(id: string, timeoutMs = 15_000) {
      const started = Date.now();
      for (;;) {
        service.kick();
        await service.settle();
        const task = service.get(id)!;
        if (["verified", "failed", "cancelled", "blocked"].includes(task.state)) return task;
        if (Date.now() - started > timeoutMs) throw new Error(`task ${id} stuck in ${task.state}: ${task.reason}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }

    const ids: string[] = [];
    // Left unset: the router picks on its own merits (local_route, free, order 0).
    for (let n = 1; n <= 4; n++) { const { task } = await service.submit(agent, spec(undefined, n)); ids.push(task.id); await until(task.id); }
    // Explicit: the same text task, but routed to the subscription model, to get a comparable sample.
    for (let n = 1; n <= 4; n++) { const { task } = await service.submit(agent, spec("claude_code", n + 4)); ids.push(task.id); await until(task.id); }

    console.log("=== Каждая задача: кого фактически выбрал диспетчер ===");
    for (const id of ids) { const task = service.get(id)!; console.log(`  ${id}: state=${task.state} executor=${task.executor} model=${task.attempts.at(-1)?.model}`); }

    console.log("\n=== Реальные события shadow_routing_recommendation (tasks.ts recordShadowRecommendation, точка 3) ===");
    for (const id of ids) {
      const events = await store.readEvents(id);
      const shadow = events.find(event => event.type === "shadow_routing_recommendation");
      console.log(`  ${id}: ${shadow ? JSON.stringify(shadow.data) : "(нет события)"}`);
    }

    const tasks = service.list({ limit: 1000 });
    const stats = summarizeExecutorPerformance(tasks);
    console.log("\n=== summarizeExecutorPerformance — построено по журналу этого прогона (точки 1/2) ===");
    console.log(JSON.stringify(stats, null, 2));

    const models = modelPerformanceReport(tasks);
    console.log("\n=== modelPerformanceReport — по конкретной модели, не по исполнителю (точка 6) ===");
    console.log(JSON.stringify(models, null, 2));

    console.log("\n=== modelPerformanceLines — строки, которые уходят в утренний дайджест (secretary/service.ts) ===");
    console.log(modelPerformanceLines(models).join("\n"));

    await service.drain();
    service.close();
    const allVerified = ids.every(id => service.get(id)?.state === "verified");
    const nemotronRow = models.find(row => row.modelId === "nvidia/nemotron-3-ultra-550b-a55b");
    const opusRow = models.find(row => row.modelId === "claude-opus-4-1");
    const comparable = Boolean(nemotronRow && opusRow && !nemotronRow.sampleTooSmall && !opusRow.sampleTooSmall);
    console.log(`\n${allVerified ? "ALL VERIFIED" : "SOME NOT VERIFIED"}; ${comparable ? "Nemotron vs Opus: достаточно данных для сравнения (точка 6)" : "недостаточно данных для сравнения"}`);
    process.exit(allVerified && comparable ? 0 : 1);
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

await main();
