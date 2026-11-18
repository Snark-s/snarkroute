import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAgentOps, type AgentOps } from "../agent-ops";
import { ActivityMonitor } from "../agent-ops/activity";
import type { ExecutorAdapter, ExecutorOutcome } from "../agent-ops/executors";
import { registerAgentOpsRoutes } from "./agent-ops";

// T05/T06 of goal g-20261114-7dd125b3: the measured executor/model performance report
// (executor-performance.ts) must be reachable over the same HTTP surface the owner and
// trusted agents already use, not just as a pure function with unit tests.
describe("GET /api/agent-ops/executor-performance", () => {
  let app: FastifyInstance;
  let ops: AgentOps;
  let directory: string;
  let tove: string;

  const workAdapter: ExecutorAdapter = {
    id: "local_route", label: "local_route",
    profile: { kinds: ["analysis"], quality: "normal", editsFiles: true, shell: false, pause: "stage_boundary", costTier: "local", order: 1, maxContextTokens: 8192 },
    probe: async () => ({ installed: true, authenticated: true, source: "test", checkedAt: new Date().toISOString() }),
    resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
    run: vi.fn(async (ctx): Promise<ExecutorOutcome> => { await writeFile(join(ctx.workdir!, "result.txt"), "done"); return { ok: true, message: "done", externalEffects: "none" }; })
  };

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "executor-performance-route-"));
    await mkdir(join(directory, "sandbox", "p"), { recursive: true });
    ops = await createAgentOps({ directory: join(directory, "data"), workspaceRoots: [join(directory, "sandbox")], adapters: [workAdapter], tickMs: 25,
      activity: new ActivityMonitor(async () => ({ at: new Date().toISOString(), ok: true, totalCpuPercent: 5, processes: [], renders: [] }), 60_000),
      telemetry: async () => ({ gpu: { name: "RTX", totalMiB: 16384, usedMiB: 2048, freeMiB: 14336, utilizationPercent: 3 }, memory: { totalMiB: 65536, usedMiB: 8192, freeMiB: 57344 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
    await ops.setManualMode(ops.registry.owner(), { mode: "free" });
    app = Fastify();
    registerAgentOpsRoutes(app, { ops: Promise.resolve(ops) });
    await app.ready();
    tove = ops.registry.issueAgentToken({ id: "app:tove", kind: "app", label: "Tove" }, 60_000);
  });

  afterAll(async () => {
    await app.close();
    await ops.tasks.drain();
    ops.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const call = (method: "GET" | "POST", url: string, headers: Record<string, string> = {}, payload?: Record<string, unknown>) =>
    app.inject({ method, url: `/api/agent-ops${url}`, headers, ...(payload === undefined ? {} : { payload }) });

  it("is closed to anonymous callers and open to trusted agents, with rows built from a real verified task", async () => {
    expect((await call("GET", "/executor-performance")).statusCode).toBe(403);

    const submitted = await call("POST", "/tasks", { "x-snarkroute-agent-token": tove },
      { goal: "Finish", workspace: join(directory, "sandbox", "p"), requirements: { kind: "analysis", quality: "normal" },
        permissions: { fileWrite: true, shell: "none", network: true }, checks: [{ type: "file_content", path: "result.txt" }] });
    expect(submitted.statusCode).toBe(202);
    const taskId = submitted.json().task.id as string;
    await vi.waitFor(() => expect(ops.tasks.get(taskId)?.state, ops.tasks.get(taskId)?.reason).toBe("verified"), { timeout: 6000 });

    const response = await call("GET", "/executor-performance", { "x-snarkroute-agent-token": tove });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { ok: boolean; rows: Array<{ executorId: string; kind: string; attempts: number; verifiedRate?: number; sampleTooSmall: boolean }>; economy: unknown[]; economyLines: string[]; shadowAccuracy: Array<{ kind: string; agreed: number; agreedVerified: number }> };
    expect(body.ok).toBe(true);
    const row = body.rows.find(entry => entry.executorId === "local_route" && entry.kind === "analysis");
    expect(row).toMatchObject({ attempts: 1, verifiedRate: 1, sampleTooSmall: true });
    // One real attempt is below executorEconomyReport's own minSample: no invented "economy" conclusion yet.
    expect(body.economy).toEqual([]);
    expect(body.economyLines).toEqual([]);
    // shadow_routing is logged on every real attempt (tasks.ts); with a single suitable candidate it
    // trivially agrees with itself, and that agreement is reflected in the accuracy report.
    const accuracy = body.shadowAccuracy.find(entry => entry.kind === "analysis");
    expect(accuracy).toMatchObject({ agreed: 1, agreedVerified: 1 });
  });
});
