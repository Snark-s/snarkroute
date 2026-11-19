// Throwaway evidence script (not part of the committed test suite): drives several *real* tasks
// through the actual AgentTaskService + HTTP route end to end, across two task kinds and two
// executors (one "local" tier, one "subscription" tier), so the executor-performance report has
// enough verified samples to clear its own minSample threshold and print a real economy/accuracy
// table instead of an empty one. Run with: pnpm exec tsx scripts/demo-executor-performance.ts
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { createAgentOps } from "../src/agent-ops";
import { ActivityMonitor } from "../src/agent-ops/activity";
import type { ExecutorAdapter, ExecutorOutcome } from "../src/agent-ops/executors";
import { QuotaLedger } from "../src/agent-ops/quota-ledger";
import { registerAgentOpsRoutes } from "../src/routes/agent-ops";

async function main() {
  const directory = await mkdtemp(join(tmpdir(), "executor-performance-demo-"));
  const sandbox = join(directory, "sandbox");

  const makeAdapter = (id: string, label: string, costTier: "local" | "subscription", model: string): ExecutorAdapter => ({
    id, label,
    profile: { kinds: ["analysis", "code_edit"], editsFiles: true, shell: false, maxContextTokens: 32_000, quality: "normal", pause: "stage_boundary", costTier, order: 1 },
    probe: async () => ({ installed: true, authenticated: true, source: "demo", checkedAt: new Date().toISOString() }),
    resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
    run: async (ctx): Promise<ExecutorOutcome> => {
      await writeFile(join(ctx.workdir!, "result.txt"), "done");
      return { ok: true, message: "done", externalEffects: "none", model };
    }
  });

  // Default AgentPolicy.allowedExecutors (agents.ts) only permits these three adapter ids; reuse
  // "local_route" and "codex_cli" (both already used this way in existing route tests) standing
  // in for the local (Nemotron-class) and subscription (Opus-class) tiers.
  const nemotron = makeAdapter("local_route", "Nemotron (локально)", "local", "nemotron-70b");
  const opus = makeAdapter("codex_cli", "Claude Opus (подписка)", "subscription", "claude-opus-5");

  // Explicit, unpersisted ledger: this demo must never touch the real production quota-ledger
  // singleton (sharedQuotaLedgerReady in ledger-instance.ts), which this script would otherwise
  // reach for since it does not run under VITEST. codex_cli's default subscription usage cap
  // (quota-ledger.ts DEFAULT_LIMITS) requires a confirmed provider quota report before it is usable.
  const ledger = new QuotaLedger();
  ledger.recordQuotaReport("codex_cli", { usedPercent: 5, source: "demo", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 5 }, { id: "week", label: "неделя", usedPercent: 5 }] });

  const ops = await createAgentOps({
    directory: join(directory, "data"), workspaceRoots: [sandbox], adapters: [nemotron, opus], tickMs: 25, ledger,
    activity: new ActivityMonitor(async () => ({ at: new Date().toISOString(), ok: true, totalCpuPercent: 5, processes: [], renders: [] }), 60_000),
    telemetry: async () => ({ gpu: { name: "RTX", totalMiB: 16384, usedMiB: 2048, freeMiB: 14336, utilizationPercent: 3 }, memory: { totalMiB: 65536, usedMiB: 8192, freeMiB: 57344 }, cpuCount: 16, capturedAt: new Date().toISOString() })
  });
  await ops.setManualMode(ops.registry.owner(), { mode: "free" });
  const app = Fastify();
  registerAgentOpsRoutes(app, { ops: Promise.resolve(ops) });
  await app.ready();
  const tove = ops.registry.issueAgentToken({ id: "app:tove", kind: "app", label: "Tove" }, 60_000);

  const call = (method: "GET" | "POST", url: string, headers: Record<string, string> = {}, payload?: Record<string, unknown>) =>
    app.inject({ method, url: `/api/agent-ops${url}`, headers, ...(payload === undefined ? {} : { payload }) });

  let n = 0;
  async function submitAndWait(kind: "analysis" | "code_edit", executor: string) {
    n += 1;
    const workspace = join(sandbox, `w-${n}`);
    await mkdir(workspace, { recursive: true });
    // rankExecutors() (router.ts) picks the first *suitable* candidate in adapter-array order; it
    // does not reorder by spec.executor. allowedExecutors is the actual hard filter that forces one
    // specific executor for this demo, the same field the real router already uses for "explicit
    // model requested" tasks.
    const submitted = await call("POST", "/tasks", { "x-snarkroute-agent-token": tove },
      { goal: `demo task ${n}`, workspace, requirements: { kind, quality: "normal" }, executor, allowedExecutors: [executor],
        permissions: { fileWrite: true, shell: "none", network: true }, checks: [{ type: "file_content", path: "result.txt" }] });
    if (submitted.statusCode !== 202) throw new Error(`submit failed: ${submitted.statusCode} ${submitted.body}`);
    const taskId = submitted.json().task.id as string;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const task = ops.tasks.get(taskId);
      if (task && (task.state === "verified" || task.state === "failed")) return task;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error(`task ${taskId} did not terminate: ${JSON.stringify(ops.tasks.get(taskId))}`);
  }

  const results: Array<{ kind: string; executor: string; state: string }> = [];
  for (let i = 0; i < 3; i++) results.push({ kind: "analysis", executor: "local_route", state: (await submitAndWait("analysis", "local_route")).state });
  for (let i = 0; i < 3; i++) results.push({ kind: "analysis", executor: "codex_cli", state: (await submitAndWait("analysis", "codex_cli")).state });
  for (let i = 0; i < 3; i++) results.push({ kind: "code_edit", executor: "local_route", state: (await submitAndWait("code_edit", "local_route")).state });
  for (let i = 0; i < 3; i++) results.push({ kind: "code_edit", executor: "codex_cli", state: (await submitAndWait("code_edit", "codex_cli")).state });

  console.log("Real task outcomes (Acceptor-verified terminal states):");
  console.table(results);

  const response = await call("GET", "/executor-performance", { "x-snarkroute-agent-token": tove });
  console.log("GET /api/agent-ops/executor-performance ->", response.statusCode);
  const body = response.json();
  console.log("rows (per executor x task kind, measured):");
  console.table(body.rows);
  console.log("economy (local matches/beats subscription, measured):");
  console.table(body.economy);
  console.log("economyLines:");
  for (const line of body.economyLines) console.log(" ", line);
  console.log("shadowAccuracy (shadow recommendation vs real Acceptor verdict):");
  console.table(body.shadowAccuracy);

  await app.close();
  await ops.tasks.drain();
  ops.close();
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

main().catch(err => { console.error(err); process.exit(1); });
