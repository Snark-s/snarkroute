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
import { registerAgentOpsRoutes } from "../src/routes/agent-ops";

async function main() {
  const directory = await mkdtemp(join(tmpdir(), "executor-performance-demo-"));
  const sandbox = join(directory, "sandbox");

  const makeAdapter = (id: string, label: string, costTier: "local" | "subscription", model: string, shouldFail: (n: number) => boolean): ExecutorAdapter => ({
    id, label,
    profile: { kinds: ["analysis", "code_edit"], editsFiles: true, shell: false, maxContextTokens: 32_000, quality: "normal", pause: "stage_boundary", costTier, order: 1 },
    probe: async () => ({ installed: true, authenticated: true, source: "demo", checkedAt: new Date().toISOString() }),
    resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
    run: async (ctx): Promise<ExecutorOutcome> => {
      const fail = shouldFail(ctx.task.attempts.length);
      if (!fail) await writeFile(join(ctx.workdir!, "result.txt"), "done");
      return fail ? { ok: false, message: "simulated verification miss", externalEffects: "none", model } : { ok: true, message: "done", externalEffects: "none", model };
    }
  });

  const nemotron = makeAdapter("nemotron_local", "Nemotron (локально)", "local", "nemotron-70b", () => false);
  const opus = makeAdapter("claude_opus_sub", "Claude Opus (подписка)", "subscription", "claude-opus-5", () => false);
  const nemotronFlaky = makeAdapter("nemotron_flaky", "Nemotron (сбойный сценарий)", "local", "nemotron-70b", (n) => n === 1);

  const ops = await createAgentOps({
    directory: join(directory, "data"), workspaceRoots: [sandbox], adapters: [nemotron, opus, nemotronFlaky], tickMs: 25,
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

  async function submitAndWait(n: number, kind: "analysis" | "code_edit", executor: string) {
    const workspace = join(sandbox, `w-${n}`);
    await mkdir(workspace, { recursive: true });
    const submitted = await call("POST", "/tasks", { "x-snarkroute-agent-token": tove },
      { goal: `demo task ${n}`, workspace, requirements: { kind, quality: "normal" }, executor,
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
  for (let i = 0; i < 3; i++) results.push({ kind: "analysis", executor: "nemotron_local", state: (await submitAndWait(results.length, "analysis", "nemotron_local")).state });
  for (let i = 0; i < 3; i++) results.push({ kind: "analysis", executor: "claude_opus_sub", state: (await submitAndWait(results.length, "analysis", "claude_opus_sub")).state });
  for (let i = 0; i < 3; i++) results.push({ kind: "code_edit", executor: "nemotron_local", state: (await submitAndWait(results.length, "code_edit", "nemotron_local")).state });
  for (let i = 0; i < 3; i++) results.push({ kind: "code_edit", executor: "claude_opus_sub", state: (await submitAndWait(results.length, "code_edit", "claude_opus_sub")).state });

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
