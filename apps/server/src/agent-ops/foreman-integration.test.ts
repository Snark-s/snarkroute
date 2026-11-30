import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import { AgentRegistry } from "./agents";
import { AgentTaskService, buildTaskPrompt, type TaskServiceDeps } from "./tasks";
import { AgentOpsStore } from "./store";
import { LockManager } from "./locks";
import { QuotaLedger } from "./quota-ledger";
import { ResourceDispatcher } from "./resources";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import { SecretaryService } from "../secretary/service";
import { GoalService } from "./goals";
import { foremanRegistry } from "./foreman";
import Fastify from "fastify";
import { registerForemanRoutes } from "../routes/foreman";
import { resolveHttpIdentity } from "../routes/agent-ops";
import type { AgentTask, TaskSpec } from "./types";
import type { ExecutorAdapter } from "./executors";
// 30.11.2026: these tests pin the legacy behaviour (approach ladder, several Acceptor returns, agents
// delegating to themselves), still in the code behind SNARK_SIMPLE=0. The default simple policy: simple-policy.test.ts.
beforeAll(() => { process.env.SNARK_SIMPLE = "0"; });
afterAll(() => { delete process.env.SNARK_SIMPLE; });

const dirs: string[] = [], services: AgentTaskService[] = [];
// These are persisted end-to-end cycles with real Python subprocesses, not unit checks.
vi.setConfig({ testTimeout: 20000 });
afterEach(async () => {
  for (const service of services.splice(0)) { service.close(); await service.drain(); }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

async function fixture(dir?: string, reviewer?: TaskServiceDeps["reviewer"]) {
  if (!dir) { dir = await mkdtemp(join(tmpdir(), "foreman-cycle-")); dirs.push(dir); }
  const workspace = join(dir, "work"); await mkdir(workspace, { recursive: true });
  const store = new AgentOpsStore(join(dir, "state")), registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 1) });
  const prompts: string[] = [];
  const adapter = (id: string): ExecutorAdapter => ({ id, label: id,
    profile: { kinds: ["code_edit"], editsFiles: true, shell: true, maxContextTokens: 200000, quality: "high", pause: "none", costTier: "subscription", order: id === "codex_cli" ? 1 : 2 },
    probe: async () => ({ installed: true, authenticated: true, source: "controlled fixture", checkedAt: new Date().toISOString() }),
    resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
    run: async context => { prompts.push(context.prompt); await writeFile(join(workspace, "result.txt"), id === "codex_cli" ? "partial" : "ready"); return { ok: true, message: "executor finished", summary: `${id} claims completion` }; }
  });
  const mode = async () => effectiveComputerMode(defaultComputerModeState());
  const dispatcher = new ResourceDispatcher({ mode, telemetry: async () => ({ memory: { totalMiB: 64000, usedMiB: 8000, freeMiB: 56000 }, cpuCount: 16, capturedAt: new Date().toISOString() }), ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }) });
  const ledger = new QuotaLedger();
  // Both executors report quota: an unknown quota is not free, so without a report Claude could never take over.
  for (const id of ["codex_cli", "claude_code"]) ledger.recordQuotaReport(id, { source: "controlled fixture", windows: [{ id: "five_hour", label: "fixture session", usedPercent: 0 }, { id: "week", label: "fixture week", usedPercent: 0 }] });
  const service = new AgentTaskService({ store, registry, ledger, locks: new LockManager(), dispatcher, adapters: [adapter("codex_cli"), adapter("claude_code")], mode, reviewer, apiUrl: "http://127.0.0.1:1", worktreeRoot: join(dir, "trees"), tickMs: 60000, workspace: { alive: async () => false } });
  await service.init(); services.push(service);
  const spec: TaskSpec = { goal: "Produce a ready result in the shared controlled workspace", workspace, executor: "codex_cli", checks: [{ type: "foreman", probe: "grep:result.txt:^ready$" }], criteria: [{ id: "ready", description: "The result is ready", review: "machine", checkIndexes: [0] }], foreman: { sources: ["result.txt"], regressionIntervalMs: 10000 }, retry: { delayMs: 10, maxDelayMs: 100, sameFailureLimit: 1 }, budget: { activeMinutes: 5, subscriptionRuns: 6 }, idempotencyKey: "foreman-controlled-cycle" };
  const goals = new GoalService({ store, tasks: service }); await goals.init();
  const secretary = new SecretaryService({ store, tasks: service, goals, registry, sandbox: workspace }); await secretary.init();
  return { service, store, registry, workspace, dir, spec, prompts, secretary, owner: registry.owner("test"), agent: registry.app("foreman-fixture", "Controlled Foreman fixture") };
}
async function until(service: AgentTaskService, id: string, predicate: (task: AgentTask) => boolean) {
  const start = Date.now();
  for (;;) { service.kick(); await service.settle(); const task = service.get(id)!; if (predicate(task)) return task; if (Date.now() - start > 12000) throw new Error(`stuck: ${task.state}: ${task.reason}`); await new Promise(resolve => setTimeout(resolve, 20)); }
}

describe("Foreman: same registry, handoff, Secretary, regression and recovery", () => {
  it("does not accept a model verdict if the source changes during independent review", async () => {
    let workspace = "";
    const f = await fixture(undefined, { review: async input => {
      await writeFile(join(workspace, "source.txt"), "changed during review");
      return { status: "reviewed", reviewer: { executor: "codex_cli", model: "controlled reviewer", level: "strong" }, review: { decision: "accept", reason: "content checked", nextStep: "done", criteria: input.verdicts.map(v => ({ ...v, status: "confirmed", reason: "content read" })) } };
    } });
    workspace = f.workspace; f.service.close(); await writeFile(join(workspace, "source.txt"), "before"); await writeFile(join(workspace, "result.txt"), "ready");
    const { task } = await f.service.submit(f.agent, { ...f.spec, foreman: { sources: ["source.txt"] }, checks: [{ type: "file_content", path: "result.txt" }], criteria: [{ id: "quality", description: "Quality against the unchanged source", review: "model", checkIndexes: [0] }] }, { inspectExisting: true });
    await f.service.verify(task.id, f.agent); expect(task.state).toBe("awaiting_verification"); expect(task.reason).toContain("изменились"); expect(task.reviews?.at(-1)?.decision).not.toBe("accept");
  });
  it("accepts a report generated by an authorized check instead of treating that output as a source edit", async () => {
    const f = await fixture(); f.service.close();
    const { task } = await f.service.submit(f.agent, { ...f.spec, foreman: {}, checks: [
      { type: "command", command: process.execPath, args: ["-e", "require('node:fs').writeFileSync('result.txt','ready')"] },
      { type: "file_contains", path: "result.txt", text: "ready" }
    ], criteria: [{ id: "report", description: "Fresh report generated and read", review: "machine", checkIndexes: [0, 1] }] }, { inspectExisting: true });
    await f.service.verify(task.id, f.agent); expect(task.state).toBe("verified");
  });
  it("revokes the green status when the checker becomes unavailable", async () => {
    const f = await fixture(); const { task } = await f.service.submit(f.agent, f.spec); await until(f.service, task.id, t => t.state === "verified");
    f.service.close(); await f.service.drain();
    const previous = process.env.SNARKROUTE_FOREMAN_PYTHON;
    process.env.SNARKROUTE_FOREMAN_PYTHON = "__missing_foreman_python_fixture__";
    try { await f.service.verify(task.id, f.agent); }
    finally { if (previous === undefined) delete process.env.SNARKROUTE_FOREMAN_PYTHON; else process.env.SNARKROUTE_FOREMAN_PYTHON = previous; }
    expect(task.state).toBe("awaiting_verification"); expect(task.foreman?.status).toBe("unknown");
    expect(foremanRegistry([task]).registry[0]._check).toBe("unchecked");
  });
  it("uses existing HTTP credentials, enforces task scope and makes retried comments idempotent", async () => {
    const f = await fixture(); const { task } = await f.service.submit(f.agent, f.spec); await until(f.service, task.id, t => t.state === "verified");
    const app = Fastify();
    registerForemanRoutes(app, Promise.resolve({ tasks: f.service, registry: f.registry } as any), resolveHttpIdentity);
    try {
      expect((await app.inject({ url: "/api/agent-ops/foreman" })).statusCode).toBe(401);
      const headers = { "x-snarkroute-agent-token": f.registry.issueAgentToken(f.agent, 60000) };
      const list = await app.inject({ url: "/api/agent-ops/foreman", headers });
      expect(list.statusCode, list.body).toBe(200);
      expect(list.json().registry[0].id).toBe(task.id);
      const foreign = { "x-snarkroute-agent-token": f.registry.issueAgentToken(f.registry.app("foreign", "Foreign fixture"), 60000) };
      expect((await app.inject({ url: `/api/agent-ops/tasks/${task.id}/context`, headers: foreign })).statusCode).toBe(403);
      const payload = { action: "comment", ids: [task.id], text: "controlled note", requestKey: "same-retry" };
      for (let i = 0; i < 2; i++) expect((await app.inject({ method: "POST", url: "/api/agent-ops/foreman/action", headers, payload })).statusCode).toBe(200);
      expect(task.foreman?.comments).toHaveLength(1);
      expect((await app.inject({ method: "POST", url: "/api/agent-ops/foreman/action", headers, payload: { action: "accept", ids: [task.id], text: "owner-board" } })).statusCode).toBe(403);
      const ownerHeaders = { "x-snarkroute-owner-session": f.registry.issueOwnerSession(60000) };
      expect((await app.inject({ method: "POST", url: "/api/agent-ops/foreman/action", headers: ownerHeaders, payload: { action: "accept", ids: [task.id], text: "fixture owner acceptance" } })).statusCode).toBe(200);
    } finally { await app.close(); }
  });
  it("rejects a Codex claim, continues with Claude, accepts independently and reports through the existing Secretary", async () => {
    const f = await fixture();
    const { task } = await f.service.submit(f.agent, f.spec);
    expect((await f.service.submit(f.agent, f.spec)).task.id).toBe(task.id);
    const done = await until(f.service, task.id, t => t.state === "verified");
    expect(done.attempts.map(a => a.executor)).toEqual(["codex_cli", "claude_code"]);
    expect(done.reviews?.some(r => ["continue", "change_approach"].includes(r.decision))).toBe(true);
    expect(f.prompts[1]).toContain("ready"); expect(f.prompts[1]).toContain("codex_cli claims completion");
    expect(done.foreman?.status).toBe("current");
    await f.secretary.tick(); expect(f.secretary.status().reports.some(r => r.text.includes(task.id) && r.text.includes("проверена"))).toBe(true);
    expect(foremanRegistry([done]).registry[0].accepted).toBeUndefined();
    await expect(f.service.foremanAction(f.agent, { action: "accept", ids: [task.id], text: "looks good" })).rejects.toThrow();
    await f.service.foremanAction(f.owner, { action: "accept", ids: [task.id], text: "looks good" });
    expect(foremanRegistry([done]).registry[0].accepted?.quote).toBe("looks good");
  });
  it("detects a regression once, persists it, restores after restart and resumes the SAME task", async () => {
    const f = await fixture(); const { task } = await f.service.submit(f.agent, f.spec); await until(f.service, task.id, t => t.state === "verified");
    f.service.close(); await f.service.drain();
    await writeFile(join(f.workspace, "result.txt"), "broken");
    await Promise.all([f.service.verify(task.id, f.agent), f.service.verify(task.id, f.agent)]);
    expect(task.state).toBe("awaiting_verification"); expect(task.foreman?.status).toBe("regressed"); expect(task.foreman?.regressions).toBe(1);
    await f.secretary.tick(); expect(f.secretary.status().reports.some(r => r.text.includes("регрессия"))).toBe(true);
    expect((await f.store.loadTasks()).find(t => t.id === task.id)?.foreman?.status).toBe("regressed");
    const restored = await fixture(f.dir); const done = await until(restored.service, task.id, t => t.state === "verified");
    expect(done.attempts.length).toBe(3); expect(done.foreman?.regressions).toBe(1);
    expect(buildTaskPrompt(done)).toContain("Immutable acceptance contract");
    expect(restored.service.list()).toHaveLength(1);
  });
  it("automatically audits enrolled accepted tasks at the stored lifecycle checkpoint", async () => {
    const f = await fixture(); const { task } = await f.service.submit(f.agent, f.spec); await until(f.service, task.id, t => t.state === "verified");
    await writeFile(join(f.workspace, "result.txt"), "broken"); task.foreman!.nextCheckAt = new Date(0).toISOString();
    await f.service.settle(); f.service.kick(); await f.service.settle();
    await until(f.service, task.id, t => t.foreman?.regressions === 1);
    await until(f.service, task.id, t => t.state === "verified");
    expect(task.foreman?.status).toBe("current");
  });
  it("pauses and resumes monitoring of an accepted task without re-executing its result", async () => {
    const f = await fixture(); const { task } = await f.service.submit(f.agent, f.spec); await until(f.service, task.id, t => t.state === "verified");
    await f.service.pause(task.id, f.agent); await writeFile(join(f.workspace, "result.txt"), "broken"); task.foreman!.nextCheckAt = new Date(0).toISOString();
    f.service.kick(); await f.service.settle(); expect(task.foreman?.regressions).toBe(0); expect(task.state).toBe("verified");
    await f.service.resume(task.id, f.agent); await until(f.service, task.id, t => t.foreman?.regressions === 1);
    await until(f.service, task.id, t => t.state === "verified" && t.foreman?.status === "current");
  });
});
