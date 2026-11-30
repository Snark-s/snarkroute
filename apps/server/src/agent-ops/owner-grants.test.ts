import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, beforeAll, afterAll } from "vitest";
import { AgentRegistry } from "./agents";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import type { ExecutorAdapter } from "./executors";
import { GoalService } from "./goals";
import { LockManager } from "./locks";
import { OwnerGrantService, parseOwnerReply } from "./owner-grants";
import { QuotaLedger } from "./quota-ledger";
import { ResourceDispatcher } from "./resources";
import { AgentOpsStore } from "./store";
import { AgentTaskService } from "./tasks";
import type { AgentTask } from "./types";
// 30.11.2026: these queue-mechanics tests run agents' tasks on a subscription executor, several Acceptor
// returns and the approach ladder: the legacy behaviour behind SNARK_SIMPLE=0. The default policy: simple-policy.test.ts.
beforeAll(() => { process.env.SNARK_SIMPLE = "0"; });
afterAll(() => { delete process.env.SNARK_SIMPLE; });

const dirs: string[] = [];
const services: AgentTaskService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) { service.close(); await service.drain(); }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const SESSION = "session-secret-0123456789abcdef";
const OTHER_SESSION = "session-secret-fedcba9876543210";

async function grants(now = { t: Date.parse("2026-11-28T10:00:00Z") }) {
  const dir = await mkdtemp(join(tmpdir(), "owner-grant-")); dirs.push(dir);
  const store = new AgentOpsStore(join(dir, "state"));
  const asked: string[] = [];
  const service = new OwnerGrantService({ store, now: () => now.t, onRequest: grant => asked.push(grant.code) });
  await service.init();
  const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 1) });
  return { dir, store, service, registry, now, asked, claude: registry.mcpClient("claude-code") };
}

describe("D-24: the owner's power of attorney from the chat", () => {
  it("reads only the owner's short answers; everything else stays a goal", () => {
    expect(parseOwnerReply("да 4821")).toEqual({ kind: "decide", approve: true, code: "4821" });
    expect(parseOwnerReply("Нет, 4821")).toEqual({ kind: "decide", approve: false, code: "4821" });
    expect(parseOwnerReply("отозвать")).toEqual({ kind: "revoke_all" });
    expect(parseOwnerReply("да")).toBeUndefined();
    expect(parseOwnerReply("да 48215")).toBeUndefined();
    expect(parseOwnerReply("сделай да 4821 потом")).toBeUndefined();
  });

  it("is asked only by an MCP session, for the closed list of scopes, and a grant cannot ask for another", async () => {
    const f = await grants();
    await expect(f.service.request(f.registry.app("tove", "Шорёк"), SESSION, { scopes: ["tasks.control_any"], reason: "уборка" })).rejects.toMatchObject({ code: "GRANT_MCP_ONLY" });
    await expect(f.service.request(f.claude, SESSION, { scopes: ["money.spend"], reason: "уборка" })).rejects.toMatchObject({ code: "GRANT_BAD_SCOPE" });
    await expect(f.service.request(f.claude, SESSION, { scopes: ["tasks.control_any"], reason: "уборка", ttlMinutes: 2000 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(f.service.request({ ...f.claude, grant: { id: "og-x", scopes: ["tasks.control_any"] } }, SESSION, { scopes: ["goals.manage_any"], reason: "ещё" })).rejects.toMatchObject({ code: "GRANT_CANNOT_GRANT" });
    const grant = await f.service.request(f.claude, SESSION, { scopes: ["tasks.control_any"], reason: "уборка зомби" });
    expect(grant).toMatchObject({ state: "pending", ttlMinutes: 60, scopes: ["tasks.control_any"] });
    expect(grant.code).toMatch(/^\d{4}$/);
    expect(f.asked).toEqual([grant.code]);
    expect(JSON.stringify(f.service.list())).not.toContain("sessionHash");
    // The same request again is the same request, not a second question.
    expect((await f.service.request(f.claude, SESSION, { scopes: ["tasks.control_any"], reason: "уборка зомби" })).id).toBe(grant.id);
  });

  it("works only in the session that asked, after the owner's answer, until it expires", async () => {
    const f = await grants();
    const grant = await f.service.request(f.claude, SESSION, { scopes: ["tasks.control_any"], reason: "уборка", ttlMinutes: 30 });
    expect(f.service.decorate(f.claude, SESSION).grant).toBeUndefined();
    await expect(f.service.decide({ code: "0000" }, true, "telegram")).rejects.toMatchObject({ code: "GRANT_NOT_FOUND" });
    const approved = await f.service.decide({ code: grant.code }, true, "telegram");
    expect(approved).toMatchObject({ state: "approved", decidedVia: "telegram" });
    expect(f.service.decorate(f.claude, SESSION).grant).toEqual({ id: grant.id, scopes: ["tasks.control_any"] });
    // Same client name, another session (another process with the shared MCP token): nothing.
    expect(f.service.decorate(f.claude, OTHER_SESSION).grant).toBeUndefined();
    expect(f.service.decorate(f.registry.mcpClient("codex"), SESSION).grant).toBeUndefined();
    // A code is answered once.
    await expect(f.service.decide({ code: grant.code }, true, "telegram")).rejects.toMatchObject({ code: "GRANT_NOT_FOUND" });
    f.now.t += 31 * 60_000;
    expect(f.service.decorate(f.claude, SESSION).grant).toBeUndefined();
    expect(f.service.list()[0].state).toBe("expired");
  });

  it("a second connection of the same chat joins with the one-time secret, and nothing else joins", async () => {
    // 28.11.2026 live check: the desktop app kept two MCP connections (mcp:claude-code and mcp:local-agent-mode…);
    // the grant asked in one was invisible to the tools of the other.
    const f = await grants();
    const desktop = f.registry.mcpClient("local-agent-mode-snarkroute-via-mcp-remote-0.15.2");
    const grant = await f.service.request(f.claude, SESSION, { scopes: ["tasks.control_any"], reason: "уборка" });
    expect(grant.attachToken).toMatch(/^[a-f0-9]{64}$/);
    // The secret is handed out once, to the asking session; lists and status never show it.
    expect(JSON.stringify(f.service.list())).not.toContain(grant.attachToken);
    expect(JSON.stringify(f.service.status(f.claude, SESSION))).not.toContain(grant.attachToken);
    // Before the owner's answer the secret gives nothing; a wrong secret never does.
    expect(f.service.withToken(desktop, grant.attachToken).grant).toBeUndefined();
    await f.service.decide({ code: grant.code }, true, "telegram");
    expect(f.service.withToken(desktop, "0".repeat(64)).grant).toBeUndefined();
    expect(f.service.decorate(desktop, OTHER_SESSION).grant).toBeUndefined();
    // After it the other connection acts under the same grant; the owner sees which name used it.
    expect(f.service.withToken(desktop, grant.attachToken).grant).toEqual({ id: grant.id, scopes: ["tasks.control_any"] });
    expect(f.service.list()[0].joined).toEqual([expect.objectContaining({ agentId: desktop.id })]);
    expect(f.service.decorate(f.claude, SESSION).grant?.id).toBe(grant.id);
    // Only MCP sessions; revoked or expired grants take nobody in.
    expect(f.service.withToken(f.registry.app("tove", "Шорёк"), grant.attachToken).grant).toBeUndefined();
    await f.service.revoke(grant.id, "workshop");
    expect(f.service.withToken(desktop, grant.attachToken).grant).toBeUndefined();
  });

  it("lapses unanswered, ends on denial and revocation, survives a restart, and limits requests", async () => {
    const f = await grants();
    const first = await f.service.request(f.claude, SESSION, { scopes: ["tasks.control_any"], reason: "раз" });
    f.now.t += 16 * 60_000;
    await expect(f.service.decide({ id: first.id }, true, "workshop")).rejects.toMatchObject({ code: "GRANT_NOT_FOUND" });
    const second = await f.service.request(f.claude, SESSION, { scopes: ["goals.manage_any"], reason: "два" });
    expect((await f.service.decide({ id: second.id }, false, "workshop")).state).toBe("denied");
    const third = await f.service.request(f.claude, SESSION, { scopes: ["tasks.resolve_any"], reason: "три" });
    await expect(f.service.request(f.claude, SESSION, { scopes: ["tasks.control_any"], reason: "четыре" })).rejects.toMatchObject({ code: "GRANT_RATE_LIMIT" });
    await f.service.decide({ id: third.id }, true, "workshop");
    const restarted = new OwnerGrantService({ store: f.store, now: () => f.now.t }); await restarted.init();
    expect(restarted.decorate(f.claude, SESSION).grant?.scopes).toEqual(["tasks.resolve_any"]);
    expect(await restarted.revoke("all", "telegram")).toHaveLength(1);
    expect(restarted.decorate(f.claude, SESSION).grant).toBeUndefined();
  });
});

async function queue() {
  const dir = await mkdtemp(join(tmpdir(), "owner-grant-queue-")); dirs.push(dir);
  const workspace = join(dir, "work"); await mkdir(workspace, { recursive: true });
  const store = new AgentOpsStore(join(dir, "state")), registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 1) });
  // An executor that is permitted and fits, but is not installed: tasks wait for it instead of running.
  const adapter: ExecutorAdapter = { id: "codex_cli", label: "codex_cli",
    profile: { kinds: ["code_edit"], editsFiles: true, shell: true, maxContextTokens: 200000, quality: "high", pause: "none", costTier: "subscription", order: 1 },
    probe: async () => ({ installed: false, authenticated: null, source: "fixture", checkedAt: new Date().toISOString() }),
    resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
    run: async () => ({ ok: false, message: "never runs" }) };
  const mode = async () => effectiveComputerMode(defaultComputerModeState());
  const dispatcher = new ResourceDispatcher({ mode, telemetry: async () => ({ memory: { totalMiB: 64000, usedMiB: 8000, freeMiB: 56000 }, cpuCount: 16, capturedAt: new Date().toISOString() }), ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }) });
  const uses: string[] = [];
  const service = new AgentTaskService({ store, registry, ledger: new QuotaLedger(), locks: new LockManager(), dispatcher, adapters: [adapter], mode, apiUrl: "http://127.0.0.1:1",
    worktreeRoot: join(dir, "trees"), tickMs: 60000, workspace: { alive: async () => false }, onGrantUse: (id, action, target) => uses.push(`${id} ${action} ${target}`) });
  services.push(service);
  await service.init();
  const goals = new GoalService({ store, tasks: service, onGrantUse: (id, action, target) => uses.push(`${id} ${action} ${target}`) });
  await goals.init();
  const settle = async (id: string, done: (task: AgentTask) => boolean) => {
    const start = Date.now();
    for (;;) { service.kick(); await service.settle(); const task = service.get(id)!; if (done(task)) return task; if (Date.now() - start > 8000) throw new Error(`stuck: ${task.state}: ${task.reason}`); await new Promise(resolve => setTimeout(resolve, 20)); }
  };
  return { service, goals, registry, workspace, uses, settle };
}

describe("D-24 in the queue: another agent's task and goal", () => {
  it("refuses without a grant, acts and journals with one, and never accepts a result without checks", async () => {
    const f = await queue();
    const tove = f.registry.app("tove", "Шорёк"), claude = f.registry.mcpClient("claude-code");
    const { task } = await f.service.submit(tove, { goal: "Чужая задача", workspace: f.workspace, requirements: { kind: "code_edit" } });
    await f.settle(task.id, current => current.state === "waiting_executor");
    await expect(f.service.cancel(task.id, claude)).rejects.toMatchObject({ code: "NOT_OWNER" });
    expect(f.service.canRead(task, claude)).toBe(false);
    const granted = { ...claude, grant: { id: "og-test", scopes: ["tasks.control_any" as const] } };
    expect(f.service.canRead(task, granted)).toBe(true);
    const cancelled = await f.service.cancel(task.id, granted, "Уборка зомби");
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.reason).toContain("mcp:claude-code по доверенности og-test");
    expect(f.uses).toEqual([`og-test cancel ${task.id}`]);
    // tasks.control_any does not include decisions; tasks.resolve_any never includes «accept without checks».
    await expect(f.service.resolve(task.id, granted, "mark_failed")).rejects.toMatchObject({ code: "NOT_OWNER" });
    const resolver = { ...claude, grant: { id: "og-r", scopes: ["tasks.resolve_any" as const] } };
    await expect(f.service.resolve(task.id, resolver, "mark_verified", "смотрел")).rejects.toMatchObject({ code: expect.stringMatching(/OWNER_ONLY|BAD_STATE/) });
  });

  it("closes another agent's goal only with goals.manage_any", async () => {
    const f = await queue();
    const tove = f.registry.app("tove", "Шорёк"), claude = f.registry.mcpClient("claude-code");
    const goal = await f.goals.create(tove, { title: "Цель Шорька" });
    await expect(f.goals.close(goal.id, claude, "cancelled")).rejects.toMatchObject({ code: "NOT_YOUR_GOAL" });
    const closed = await f.goals.close(goal.id, { ...claude, grant: { id: "og-g", scopes: ["goals.manage_any"] } }, "cancelled", "уборка");
    expect(closed.state).toBe("cancelled");
    expect(f.uses).toEqual([`og-g goal_close:cancelled ${goal.id}`]);
  });
});

describe("Zombies do not appear (28.11.2026)", () => {
  it("closing a goal ends its stages even when another agent owns them", async () => {
    const f = await queue();
    const driver = f.registry.mcpClient("claude-code"), tove = f.registry.app("tove", "Шорёк");
    const goal = await f.goals.create(driver, { title: "Цель 11" });
    const { task } = await f.service.submit(tove, { goal: "Этап чужой цепочки", workspace: f.workspace, goalId: goal.id, requirements: { kind: "code_edit" } });
    await f.settle(task.id, current => current.state === "waiting_executor");
    await f.goals.close(goal.id, driver, "cancelled");
    const after = f.service.get(task.id)!;
    expect(after.state).toBe("cancelled");
    expect(after.reason).toContain(`Цель ${goal.id} отменена (mcp:claude-code)`);
  });

  it("a waiting task whose goal is already closed is cancelled by the system", async () => {
    const f = await queue();
    const tove = f.registry.app("tove", "Шорёк");
    const goal = await f.goals.create(tove, { title: "Уже закрыта" });
    const { task } = await f.service.submit(tove, { goal: "Этап", workspace: f.workspace, goalId: goal.id, requirements: { kind: "code_edit" } });
    await f.settle(task.id, current => current.state === "waiting_executor");
    // Closed «done» keeps no open stage check for the owner path; emulate a goal closed around a waiting stage.
    await f.goals.close(goal.id, f.registry.owner("test"), "done");
    const reaped = await f.settle(task.id, current => current.state === "cancelled");
    expect(reaped.reason).toContain(`цель ${goal.id} закрыта (done)`);
  });

  it("a task no executor can ever take fails with the reason instead of waiting", async () => {
    const f = await queue();
    const tove = f.registry.app("tove", "Шорёк");
    // agent_tool: the only executor does code_edit; nothing in the catalog can change that.
    const { task } = await f.service.submit(tove, { goal: "Живой прогон в браузере", workspace: f.workspace, requirements: { kind: "agent_tool" } });
    const failed = await f.settle(task.id, current => current.state === "failed" || current.state === "waiting_executor");
    expect(failed.state).toBe("failed");
    expect(failed.reason).toContain("Ни один исполнитель не может взять задачу");
  });
});
