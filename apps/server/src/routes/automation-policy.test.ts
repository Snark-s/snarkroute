import Fastify, { type FastifyInstance } from "fastify";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAgentOps, type AgentOps } from "../agent-ops";
import { AgentOpsStore } from "../agent-ops/store";
import { QuotaLedger } from "../agent-ops/quota-ledger";
import { ActivityMonitor } from "../agent-ops/activity";
import type { ExecutorAdapter } from "../agent-ops/executors";
import { registerAgentOpsRoutes } from "./agent-ops";

describe("automation policy API and running scheduler", () => {
  let dir: string, ops: AgentOps, app: FastifyInstance, owner: Record<string, string>, agent: Record<string, string>, store: AgentOpsStore;
  const execute = vi.fn(async context => { await writeFile(join(context.workdir, "result.txt"), "done"); return { ok: true, message: "done", summary: "done" }; });
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "automation-policy-")); store = new AgentOpsStore(join(dir, "data"));
    const ledger = new QuotaLedger({ persist: state => store.writeState("quota-ledger", state) });
    ledger.recordQuotaReport("codex_cli", { source: "controlled provider", windows: [{ id: "five_hour", label: "5 ч", usedPercent: 73, resetsAt: new Date(Date.now() + 3600_000).toISOString() }, { id: "week", label: "Неделя", usedPercent: 15 }] });
    const adapter: ExecutorAdapter = { id: "codex_cli", label: "controlled Codex", profile: { kinds: ["analysis"], editsFiles: true, shell: true, maxContextTokens: 100_000, quality: "high", pause: "none", costTier: "subscription", order: 1 }, probe: async () => ({ installed: true, authenticated: true, checkedAt: new Date().toISOString(), source: "test provider" }), resourceRequest: () => ({ class: "light", cpuSlots: 1 }), run: execute };
    ops = await createAgentOps({ directory: join(dir, "data"), workspaceRoots: [dir], adapters: [adapter], ledger, tickMs: 100,
      activity: new ActivityMonitor(async () => ({ at: new Date().toISOString(), ok: true, totalCpuPercent: 0, processes: [], renders: [] }), 60_000),
      telemetry: async () => ({ memory: { totalMiB: 65536, freeMiB: 57344, usedMiB: 8192 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
    app = Fastify(); registerAgentOpsRoutes(app, { ops: Promise.resolve(ops) }); await app.ready();
    owner = { "x-snarkroute-owner-session": ops.registry.issueOwnerSession(60_000) };
    agent = { "x-snarkroute-agent-token": ops.registry.issueAgentToken({ id: "app:secretary", kind: "app", label: "Секретарь" }, 60_000) };
  });
  afterAll(async () => { await app.close(); ops.close(); await ops.tasks.drain(); await ops.store.flush(); await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const put = (payload: Record<string, unknown>, headers = owner) => app.inject({ method: "PUT", url: "/api/agent-ops/automation-policy", payload, headers });

  it("validates settings and only lets the owner modify the shared policy", async () => {
    expect((await put({ localFallbackEnabled: false }, {})).statusCode).toBe(403);
    expect((await put({ localFallbackEnabled: false }, agent)).statusCode).toBe(403);
    for (const payload of [{}, { extra: true }, { subscriptions: { codex: { weeklyPercent: -1 } } }, { subscriptions: { claude: { fiveHourPercent: 101 } } }, { localFallbackEnabled: "yes" }, { cloudExecutorsEnabled: "yes" }]) expect((await put(payload)).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/agent-ops/automation-policy" })).json().policy.subscriptions.codex.windows.five_hour.usedPercent).toBe(73);
  });

  it("exposes read-only usage status without model execution", async () => {
    const response = await app.inject({ method: "GET", url: "/api/agent-ops/usage-status", headers: agent });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json().policy.subscriptions.codex.windows.five_hour).toMatchObject({ usedPercent: 73, remainingPercent: 27, trend: { ratePercentPerHour: null } });
    expect(execute).not.toHaveBeenCalled();
  });

  it("wakes a waiting task immediately without restarting, persists independent windows and retains the policy on restore", async () => {
    const workspace = join(dir, "workspace"); await mkdir(workspace);
    const { task } = await ops.tasks.submit(ops.registry.app("secretary", "Секретарь"), { goal: "Тестовая задача Секретаря ожидает допустимого исполнителя", workspace, executor: "codex_cli", requirements: { kind: "analysis", quality: "normal" }, checks: [{ type: "file_contains", path: "result.txt", text: "done" }], criteria: [{ id: "done", description: "Результат действительно записан", review: "machine", checkIndexes: [0] }], permissions: { fileWrite: true, shell: "none", network: false }, idempotencyKey: "policy-wait" });
    await vi.waitFor(() => expect(task.state).toBe("waiting_executor")); expect(execute).not.toHaveBeenCalled();
    task.nextAttemptAt = new Date(Date.now() + 30 * 60_000).toISOString();
    const response = await put({ subscriptions: { codex: { fiveHourPercent: 80, weeklyPercent: 55 }, claude: { enabled: false } }, localFallbackEnabled: true });
    expect(response.statusCode).toBe(200);
    await vi.waitFor(() => expect(task.state).toBe("verified"), { timeout: 5000 }); expect(execute).toHaveBeenCalledTimes(1);
    await store.flush();
    const restored = new QuotaLedger(); restored.restore(await store.readState("quota-ledger", {}));
    expect(restored.automationPolicy().subscriptions.codex).toMatchObject({ fiveHourPercent: 80, weeklyPercent: 55, enabled: true });
    expect(restored.automationPolicy().subscriptions.claude.enabled).toBe(false);
    expect(restored.automationPolicy().localFallbackEnabled).toBe(true);
  });

  it("exposes the cloud executor switch to the owner, persists it and stops the queue from taking them", async () => {
    const response = await put({ cloudExecutorsEnabled: false });
    expect(response.statusCode).toBe(200);
    expect(response.json().policy.cloudExecutorsEnabled).toBe(false);
    expect((await app.inject({ method: "GET", url: "/api/agent-ops/automation-policy" })).json().policy.cloudExecutorsEnabled).toBe(false);
    expect(ops.ledger.availability("opencode_cli", "free")).toMatchObject({ usable: false, reason: "Облачные исполнители (OpenCode, API-модели) выключены владельцем." });
    expect((await put({ cloudExecutorsEnabled: true })).json().policy.cloudExecutorsEnabled).toBe(true);
    expect(ops.ledger.availability("opencode_cli", "free").usable).toBe(true);
  });
});
