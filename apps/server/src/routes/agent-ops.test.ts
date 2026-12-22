import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAgentOps, type AgentOps } from "../agent-ops";
import { ActivityMonitor } from "../agent-ops/activity";
import { currentOpsContext } from "../agent-ops/context";
import { DesktopMemoryProfile } from "../agent-ops/desktop-memory-profile";
import type { ExecutorAdapter, ExecutorProfile } from "../agent-ops/executors";
import { localServicePort } from "../services/local-service-endpoints";
import { OwnerLoginCodes, registerAgentOpsRoutes } from "./agent-ops";

const profile: ExecutorProfile = { kinds: ["text", "analysis", "code_edit"], editsFiles: true, shell: true, maxContextTokens: 100_000, quality: "high", pause: "none", costTier: "subscription", order: 1 };
const idleExecutor: ExecutorAdapter = {
  id: "codex_cli", label: "fake codex", profile,
  probe: async () => ({ installed: true, authenticated: true, checkedAt: new Date().toISOString(), source: "fake" }),
  resourceRequest: () => ({ class: "light", cpuSlots: 1 }),
  // Never finishes during the test: the queue state stays stable.
  run: () => new Promise(() => undefined)
};

describe("agent-ops HTTP authorization", () => {
  let app: FastifyInstance;
  let ops: AgentOps;
  let directory: string;
  let tove: string;
  let factory: string;
  const launcherOrigin = `http://127.0.0.1:${localServicePort("launcher")}`;

  beforeAll(async () => {
    vi.stubEnv("SNARKROUTE_LAUNCHER_TOKEN", "launcher-secret-for-test");
    directory = await mkdtemp(join(tmpdir(), "agent-ops-http-"));
    await mkdir(join(directory, "sandbox", "p"), { recursive: true });
    const broken = join(directory, "data", "tasks", "t-broken-fixture");
    await mkdir(broken, { recursive: true });
    await writeFile(join(broken, "task.json"), '{"private-test":');
    await mkdir(join(directory, "data", "tasks", "t-missing-fixture"), { recursive: true });
    ops = await createAgentOps({ directory: join(directory, "data"), workspaceRoots: [join(directory, "sandbox")], adapters: [idleExecutor], tickMs: 60_000,
      activity: new ActivityMonitor(async () => ({ at: new Date().toISOString(), ok: true, totalCpuPercent: 5, processes: [], renders: [] }), 60_000),
      telemetry: async () => ({ gpu: { name: "RTX", totalMiB: 16384, usedMiB: 2048, freeMiB: 14336, utilizationPercent: 3 }, memory: { totalMiB: 65536, usedMiB: 8192, freeMiB: 57344 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
    app = Fastify();
    registerAgentOpsRoutes(app, { ops: Promise.resolve(ops) });
    app.get("/__context", async () => currentOpsContext());
    await app.ready();
    tove = ops.registry.issueAgentToken({ id: "app:tove", kind: "app", label: "Tove" }, 60_000);
    factory = ops.registry.issueAgentToken({ id: "app:factory", kind: "app", label: "Factory" }, 60_000);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await app.close();
    await ops.tasks.drain();
    ops.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const call = (method: "GET" | "POST" | "PUT", url: string, headers: Record<string, string> = {}, payload?: Record<string, unknown>) =>
    app.inject({ method, url: `/api/agent-ops${url}`, headers, ...(payload === undefined ? {} : { payload }) });

  it("gives no owner rights without a credential", async () => {
    expect((await call("PUT", "/mode", {}, { mode: "free" })).statusCode).toBe(401);
    expect((await call("POST", "/desktop-memory/release", {}, { profile: "maximum" })).statusCode).toBe(401);
    expect((await call("PUT", "/schedule", {}, { rules: [] })).statusCode).toBe(401);
    expect((await call("POST", "/tasks", {}, { goal: "x" })).statusCode).toBe(401);
    expect((await call("POST", "/leases", {}, { class: "heavy", vramMiB: 1024 })).statusCode).toBe(401);
    expect((await call("POST", "/simulate", {}, { executor: "codex_cli" })).statusCode).toBe(401);
    expect((await call("GET", "/agents")).statusCode).toBe(401);
    expect((await call("GET", "/workshop-performance")).statusCode).toBe(401);
    expect((await call("GET", "/workshop-performance", { "x-snarkroute-agent-token": tove })).statusCode).toBe(403);
    const status = await call("GET", "/status");
    expect(status.statusCode).toBe(200);
    expect(status.json().identity).toEqual({ id: "anonymous", kind: "anonymous" });
  });

  it("protects the Bridge launch profiles from agent tokens and anonymous changes", async () => {
    for (const method of ["GET", "PUT"] as const) {
      const payload = method === "PUT" ? { policy: { default: { profile: "unlimited" } } } : undefined;
      expect((await call(method, "/desktop-memory/launch-profiles", {}, payload)).statusCode).toBe(401);
      expect((await call(method, "/desktop-memory/launch-profiles", { "x-snarkroute-agent-token": tove }, payload)).statusCode).toBe(403);
    }
  });

  it("does not let an anonymous caller or another agent trigger Buzha's inbox reads", async () => {
    for (const headers of [{}, { "x-snarkroute-agent-token": tove }]) {
      const response = await app.inject({ method: "POST", url: "/api/agents/buzha/communications/poll", headers, payload: {} });
      expect(response.statusCode).toBe(403); expect(response.json().code).toBe("OWNER_ONLY");
    }
  });

  it("grants the owner session only against a launcher-issued one-time code, never for browser headers", async () => {
    process.env.SNARKROUTE_LAUNCHER_TOKEN = "launcher-secret-for-test";
    const browserLike = { origin: launcherOrigin, "sec-fetch-mode": "cors", referer: `${launcherOrigin}/`, host: "127.0.0.1:4317" };
    expect((await call("POST", "/owner-session", browserLike, {})).statusCode).toBe(401);
    expect((await call("POST", "/owner-login/code", browserLike, {})).statusCode).toBe(403);
    expect((await call("POST", "/owner-login/code", { "x-snarkroute-agent-token": tove }, {})).statusCode).toBe(403);
    const issued = await call("POST", "/owner-login/code", { authorization: "Bearer launcher-secret-for-test" }, {});
    expect(issued.statusCode).toBe(200);
    const code = issued.json().code as string;
    const granted = await call("POST", "/owner-session", {}, { code });
    expect(granted.statusCode).toBe(200);
    expect((await call("POST", "/owner-session", {}, { code })).statusCode).toBe(401);
    const session = granted.json().session as string;
    const performance = await call("GET", "/workshop-performance?period=day", { "x-snarkroute-owner-session": session });
    expect(performance.statusCode).toBe(200);
    expect(performance.json()).toMatchObject({ ok: true, report: { period: "day", overall: { tasks: 0 } } });
    expect((await call("GET", "/workshop-performance?period=invalid", { "x-snarkroute-owner-session": session })).statusCode).toBe(400);
    expect((await call("PUT", "/mode", { "x-snarkroute-owner-session": session }, { mode: "owner_busy", minutes: 5 })).statusCode).toBe(200);
    const preferences = { enabled: false, profile: "custom" as const, selected: [], excluded: [], backgroundSelected: [], highSelected: [], labels: {} };
    const release = vi.spyOn(DesktopMemoryProfile.prototype, "release");
    try {
      release.mockResolvedValueOnce({ preferences, saved: true, attempted: 1, closed: 0, results: ["App: осталось запущено"] });
      const skipped = await call("POST", "/desktop-memory/release", { "x-snarkroute-owner-session": session }, preferences);
      expect(skipped.statusCode).toBe(200);
      expect(skipped.json()).toMatchObject({ closed: 0, results: ["App: осталось запущено"] });
      expect((await ops.mode()).mode).toBe("owner_busy");
      release.mockResolvedValueOnce({ preferences, saved: true, attempted: 1, closed: 1, results: ["App: закрыто"] });
      const closed = await call("POST", "/desktop-memory/release", { "x-snarkroute-owner-session": session }, preferences);
      expect(closed.statusCode).toBe(200);
      expect(closed.json()).toMatchObject({ closed: 1, preferences: { enabled: false } });
      expect((await ops.mode()).mode).toBe("free");
      expect(release).toHaveBeenCalledWith(preferences);
    } finally {
      release.mockRestore();
    }
    expect((await call("PUT", "/mode", { "x-snarkroute-owner-session": `${session}x` }, { mode: "free" })).statusCode).toBe(401);
    expect((await call("GET", "/agents", { "x-snarkroute-owner-session": session })).statusCode).toBe(200);
    expect((await call("PUT", "/mode", { "x-snarkroute-owner-session": session }, { mode: null })).statusCode).toBe(200);
    // Revoking ends every session issued so far.
    expect((await call("POST", "/owner-session/revoke-all", { "x-snarkroute-owner-session": session }, {})).statusCode).toBe(200);
    expect((await call("GET", "/agents", { "x-snarkroute-owner-session": session })).statusCode).toBe(401);
  });

  it("expires codes after two minutes", () => {
    let now = 0;
    const codes = new OwnerLoginCodes(() => now);
    const code = codes.issue();
    now += 121_000;
    expect(codes.redeem(code)).toBe(false);
    const next = codes.issue();
    expect(codes.redeem(next)).toBe(true);
    expect(codes.redeem(next)).toBe(false);
  });

  it("reports skipped task files only to the owner, without leaking file names or touching data", async () => {
    const issued = await call("POST", "/owner-login/code", { authorization: "Bearer launcher-secret-for-test" });
    const login = await call("POST", "/owner-session", {}, { code: issued.json().code });
    const path = "/tasks?view=board";
    const board = await call("GET", path, { "x-snarkroute-owner-session": login.json().session });
    expect(board.json().loadIssues).toEqual({ invalid: 1, unreadable: 1, directory: 0 });
    expect(board.body).not.toContain("t-broken-fixture");
    expect(board.body).not.toContain("private-test");
    expect(await readFile(join(directory, "data", "tasks", "t-broken-fixture", "task.json"), "utf8")).toBe('{"private-test":');
    for (const headers of [{}, { "x-snarkroute-agent-token": factory }]) {
      expect((await call("GET", path, headers as Record<string, string>)).json()).not.toHaveProperty("loadIssues");
    }
  });

  it("keeps open tasks visible ahead of recent history and pages only readable board rows", async () => {
    const agent = ops.registry.owner("board fixture");
    const { task } = await ops.tasks.submit(agent, { goal: "Older task", dispatch: "manual", handoff: { prompt: "private prompt" } });
    const { task: recent } = await ops.tasks.submit(agent, { goal: "Newer task", dispatch: "manual", handoff: { prompt: "private prompt" } }, { scheduleJobId: "partner.outreach" });
    try {
      await ops.tasks.cancel(recent.id, agent);
      const issued = await call("POST", "/owner-login/code", { authorization: "Bearer launcher-secret-for-test" });
      const login = await call("POST", "/owner-session", {}, { code: issued.json().code });
      const owner = { "x-snarkroute-owner-session": login.json().session };
      const path = "/tasks?view=board&limit=1";
      const first = (await call("GET", path, owner)).json();
      expect(first).toMatchObject({ total: 2, tasks: [{ id: task.id, state: "paused", handoffStatus: { code: "ready" } }] });
      expect(first.tasks[0]).not.toHaveProperty("lastProgress");
      expect(JSON.stringify(first)).not.toContain("private prompt");
      const second = (await call("GET", path + "&offset=1", owner)).json();
      expect(second.tasks[0].id).toBe(recent.id);
      expect(second.revision).toMatch(/^[0-9a-f]{64}$/);
      expect(second.revision).toEqual(first.revision);
      const { id: goalId } = await ops.goals.create(agent, { title: "Доступная цель" });
      recent.spec.goalId = goalId;
      await ops.goals.close(goalId, agent, "done");
      const next = (await call("GET", path + "&offset=1", owner)).json();
      expect(next.tasks[0]).toMatchObject({ id: recent.id, goalState: "done", scheduleJobId: "partner.outreach" });
      expect(next.revision).not.toEqual(first.revision);
      expect((await call("GET", path, { "x-snarkroute-agent-token": factory })).json()).toMatchObject({ tasks: [], total: 0 });
      expect((await call("GET", "/tasks?limit=1", owner)).json().tasks[0].spec.handoff.prompt).toBe("private prompt");
      expect(first.tasks[0]).not.toHaveProperty("reviewRetryAt");
      task.state = "awaiting_verification";
      task.reviewPending = true;
      task.nextAttemptAt = new Date(Date.now() + 60_000).toISOString();
      task.waiting = { reason: "executor", since: task.updatedAt, minutes: 0, pausedMinutes: 0, resourceMinutes: 0 };
      const waiting = (await call("GET", path, owner)).json();
      expect(waiting.tasks[0].reviewRetryAt).toBe(task.nextAttemptAt);
    } finally {
      await ops.tasks.cancel(task.id, agent);
      await ops.tasks.cancel(recent.id, agent);
    }
  });

  it("includes direct readable relatives across board pages and in detail without forwarding prompts", async () => {
    const agent = ops.registry.owner("relations");
    const manual = { dispatch: "manual" as const, handoff: { prompt: "do not project this" } };
    const { task: parent } = await ops.tasks.submit(agent, { goal: "Original task", ...manual });
    const { task: child } = await ops.tasks.submit(agent, { goal: "Delegated task", parentTaskId: parent.id, ...manual });
    const { task: nested } = await ops.tasks.submit(agent, { goal: "Nested task", parentTaskId: child.id, ...manual });
    const issued = await call("POST", "/owner-login/code", { authorization: "Bearer launcher-secret-for-test" });
    const login = await call("POST", "/owner-session", {}, { code: issued.json().code });
    const owner = { "x-snarkroute-owner-session": login.json().session };
    const link = ({ id, title, state }: typeof parent) => ({ id, title, state });
    const details = async (id: string, credentials = owner as Record<string, string>) =>
      (await call("GET", "/tasks/" + id, credentials)).json();
    try {
      const expected = { parent: link(parent), children: [link(nested)] };
      expect((await details(child.id)).relations).toEqual(expected);
      expect((await details(parent.id)).relations).toEqual({ children: [link(child)] });
      const page = async (offset: number) => (await call("GET", "/tasks?view=board&limit=1&offset=" + offset, owner)).json().tasks[0];
      const pages = await Promise.all([page(0), page(1), page(2)]);
      expect(pages.find(row => row.id === child.id).relations).toEqual(expected);
      expect(JSON.stringify(pages)).not.toContain(manual.handoff.prompt);
      // A task reassigned to an agent must not reveal the owner's adjacent tasks.
      const original = child.agentId;
      try {
        child.agentId = "app:tove";
        const headers = { "x-snarkroute-agent-token": tove };
        const visible = await details(child.id, headers);
        expect(visible.task.id).toBe(child.id);
        expect(visible.relations).toEqual({ children: [] });
        const board = (await call("GET", "/tasks?view=board", headers)).json();
        expect(board.tasks).toHaveLength(1);
        expect(board.tasks[0].relations).toEqual({ children: [] });
      } finally { child.agentId = original; }
    } finally { await ops.tasks.cancel(parent.id, agent); }
  });

  it("keeps the readable event tail when an interior line and the final write are broken", async () => {
    const agent = ops.registry.owner("journal fixture");
    const { task } = await ops.tasks.submit(agent, { goal: "Journal fixture", dispatch: "manual", handoff: { prompt: "test" } });
    await ops.tasks.cancel(task.id, agent);
    const issued = await call("POST", "/owner-login/code", { authorization: "Bearer launcher-secret-for-test" });
    const login = await call("POST", "/owner-session", {}, { code: issued.json().code });
    const owner = { "x-snarkroute-owner-session": login.json().session };
    const url = "/tasks/" + task.id;
    const path = join(directory, "data", "tasks", task.id, "events.jsonl");
    const entry = (message: string) => JSON.stringify({ at: task.updatedAt, type: "state", message });
    const rows = Array.from({ length: 240 }, (_, i) => entry(String(i)));
    const long = "Файл 📄".repeat(12000);
    const journal = [...rows, entry(long), "null", '{"private-test":', entry("После сбоя"), '{"type":"unfinished'].join("\r\n");
    await writeFile(path, journal);
    const reply = await call("GET", url, owner);
    expect(reply.statusCode).toBe(200);
    const { events, eventIssues } = reply.json();
    expect(events).toHaveLength(197);
    expect(events[0].message).toBe("45");
    expect(events.at(-2).message).toBe(long);
    expect(events.at(-1).message).toBe("После сбоя");
    expect(eventIssues).toEqual({ invalid: 3 });
    expect(reply.body).not.toContain("private-test");
    expect(await readFile(path, "utf8")).toBe(journal);
    const denied = await call("GET", url, { "x-snarkroute-agent-token": factory });
    expect([403, 404]).toContain(denied.statusCode);
    expect(denied.json()).not.toHaveProperty("eventIssues");
    await writeFile(path, [entry("Начало"), "", entry("Конец"), ""].join("\r\n"));
    const healthy = (await call("GET", url, owner)).json();
    expect(healthy.events.map((e: { message: string }) => e.message)).toEqual(["Начало", "Конец"]);
    expect(healthy).not.toHaveProperty("eventIssues");
    await rm(path);
    const unavailable = (await call("GET", url, owner)).json();
    expect(unavailable.events).toEqual([]);
    expect(unavailable.eventIssues).toEqual({ unreadable: true });
  });

  it("applies the same limits to an agent over HTTP as over MCP", async () => {
    expect((await call("PUT", "/mode", { "x-snarkroute-agent-token": tove }, { mode: "free" })).statusCode).toBe(403);
    expect((await call("PUT", "/limits", { "x-snarkroute-agent-token": tove }, { background: { reserveVramMiB: 0 } })).statusCode).toBe(403);
    expect((await call("POST", "/simulate", { "x-snarkroute-agent-token": tove }, { executor: "codex_cli" })).statusCode).toBe(403);
    const submitted = await call("POST", "/tasks", { "x-snarkroute-agent-token": tove }, { goal: "Fix the thing", workspace: join(directory, "sandbox", "p"), priority: 100 });
    expect(submitted.statusCode).toBe(202);
    const task = submitted.json().task as { id: string; priority: number };
    expect(task.priority).toBe(70);
    expect((await call("GET", `/tasks/${task.id}`, { "x-snarkroute-agent-token": tove })).statusCode).toBe(200);
    expect((await call("GET", `/tasks/${task.id}`, { "x-snarkroute-agent-token": factory })).statusCode).toBe(403);
    expect((await call("GET", `/tasks/${task.id}/result`, { "x-snarkroute-agent-token": factory })).statusCode).toBe(403);
    expect((await call("GET", `/tasks/${task.id}`)).statusCode).toBe(403);
    expect((await call("POST", `/tasks/${task.id}/cancel`, { "x-snarkroute-agent-token": factory })).statusCode).toBe(403);
    expect((await call("GET", "/status", { "x-snarkroute-agent-token": factory })).json().tasks).toEqual([]);
    expect((await call("POST", "/tasks", { "x-snarkroute-agent-token": tove }, { goal: "escape", workspace: tmpdir() })).statusCode).toBe(403);
    await ops.tasks.cancel(task.id, ops.registry.owner());
  });

  it("holds an agent's direct resource request to the computer mode", async () => {
    await ops.setManualMode(ops.registry.owner(), { mode: "owner_busy" });
    const lease = await call("POST", "/leases", { "x-snarkroute-agent-token": tove }, { class: "heavy", vramMiB: 1024, purpose: "direct" });
    expect(lease.statusCode).toBe(409);
    expect(lease.json()).toMatchObject({ granted: false, waitFor: "window" });
    expect((await call("POST", "/admission", { "x-snarkroute-agent-token": tove }, { class: "heavy", vramMiB: 1024 })).json()).toMatchObject({ granted: false, waitFor: "window" });
    await ops.setManualMode(ops.registry.owner(), { mode: null });
  });

  it("runs every request that carries an agent token as that agent, and rejects bad tokens", async () => {
    const plain = await app.inject({ method: "GET", url: "/__context" });
    expect(plain.json()).toMatchObject({ origin: "owner" });
    const agent = await app.inject({ method: "GET", url: "/__context", headers: { "x-snarkroute-agent-token": tove } });
    expect(agent.json()).toMatchObject({ origin: "agent", agentId: "app:tove" });
    expect((await app.inject({ method: "GET", url: "/__context", headers: { "x-snarkroute-agent-token": "forged.token" } })).statusCode).toBe(401);
  });

  it("renews a launched agent's token without changing who it is", async () => {
    const renewed = await call("POST", "/token/refresh", { "x-snarkroute-agent-token": tove });
    expect(renewed.statusCode).toBe(200);
    expect(ops.registry.identityFromToken(renewed.json().token)?.id).toBe("app:tove");
    expect((await call("POST", "/token/refresh")).statusCode).toBe(403);
  });

  // D-03/13: a goal question reaches the owner only through «Вопросы агентов» (Secretary tab),
  // never as an answerable field on the Tasks tab — and the agent's own answer round-trips on the goal.
  it("puts a goal's owner question in «Вопросы агентов», hides it from agents, and returns the owner's answer to the goal", async () => {
    const created = await call("POST", "/goals", { "x-snarkroute-agent-token": tove }, { title: "Этап: проверка вопроса по цели через Секретаря" });
    expect(created.statusCode).toBe(201);
    const goalId = created.json().goal.id as string;
    const asked = await call("POST", `/goals/${goalId}/ask`, { "x-snarkroute-agent-token": tove }, { reason: "owner_decision", text: "Вариант А или Б?" });
    expect(asked.statusCode).toBe(200);

    // An agent token never sees «Вопросы агентов» — only the owner session does (R-08).
    expect((await call("GET", "/owner-questions", { "x-snarkroute-agent-token": tove })).statusCode).toBe(403);

    process.env.SNARKROUTE_LAUNCHER_TOKEN = "launcher-secret-for-test";
    const issued = await call("POST", "/owner-login/code", { authorization: "Bearer launcher-secret-for-test" }, {});
    const granted = await call("POST", "/owner-session", {}, { code: issued.json().code as string });
    const session = granted.json().session as string;

    const before = await call("GET", "/owner-questions", { "x-snarkroute-owner-session": session });
    expect(before.statusCode).toBe(200);
    expect(before.json().goalQuestions).toMatchObject([{ goalId, text: "Вариант А или Б?", reason: "owner_decision" }]);

    const answered = await call("POST", `/goals/${goalId}/answer`, { "x-snarkroute-owner-session": session }, { answer: "Вариант Б" });
    expect(answered.statusCode).toBe(200);

    const after = await call("GET", "/owner-questions", { "x-snarkroute-owner-session": session });
    expect(after.json().goalQuestions).toEqual([]);

    // The answer reaches the driving agent on the goal itself, not through a Tasks-tab field.
    const reread = await call("GET", `/goals/${goalId}`, { "x-snarkroute-agent-token": tove });
    expect(reread.json().goal.ownerQuestion).toBeUndefined();
    expect(reread.json().goal.ownerAnswers).toMatchObject([{ answer: "Вариант Б" }]);

    await ops.goals.close(goalId, ops.registry.owner(), "cancelled");
    await call("POST", "/owner-session/revoke-all", { "x-snarkroute-owner-session": session }, {});
  });
  it("serves only owner-readable accepted text artifacts from the task store", async () => {
    const identity = ops.registry.owner("test");
    const { task } = await ops.tasks.submit(identity, { goal: "Example result route", requirements: { kind: "text" } });
    task.state = "verified";
    const artifactPath = await ops.store.writeArtifact(task.id, "result.md", "Готовый текст");
    task.result = { summary: "Готово", executor: "test", cost: { tier: "local", providerCost: 0, note: "fixture" }, changedFiles: [], checks: [], artifactPath };
    const token = "workshop-artifact-test-token";
    const previous = process.env.SNARKROUTE_LAUNCHER_TOKEN;
    process.env.SNARKROUTE_LAUNCHER_TOKEN = token;
    try {
      const url = "/tasks/" + task.id + "/text-result";
      expect((await call("GET", url, { "x-snarkroute-agent-token": tove })).statusCode).toBe(403);
      const owner = { authorization: "Bearer " + token };
      expect((await call("GET", url, owner)).json()).toMatchObject({ ok: true, text: "Готовый текст", truncated: false });
      task.state = "failed";
      expect((await call("GET", url, owner)).json()).toMatchObject({ ok: true, text: null });
    } finally {
      if (previous === undefined) delete process.env.SNARKROUTE_LAUNCHER_TOKEN;
      else process.env.SNARKROUTE_LAUNCHER_TOKEN = previous;
    }
  });

  it("applies named mode presets without desktop actions and keeps settings separate", async () => {
    const token = "workshop-profile-test-token";
    const previous = process.env.SNARKROUTE_LAUNCHER_TOKEN;
    process.env.SNARKROUTE_LAUNCHER_TOKEN = token;
    const owner = { authorization: "Bearer " + token };
    try {
      expect((await call("GET", "/mode/profiles", {})).statusCode).toBe(401);
      expect((await call("PUT", "/mode/profiles/render", owner, { minutes: 90, reserveRamMiB: 15000 })).statusCode).toBe(200);
      expect((await call("PUT", "/mode/profiles/constructor", owner, { minutes: 90 })).statusCode).toBe(400);
      const applied = await call("POST", "/mode/profiles/render/apply", owner);
      expect(applied.json()).toMatchObject({ ok: true, mode: { mode: "owner_busy", profileId: "render", limits: { reserveRamMiB: 15000, heavy: false, maxLight: 0 } } });
      const profiles = (await call("GET", "/mode/profiles", owner)).json();
      expect(profiles.profiles).toHaveLength(6);
      // The forecast names the measured memory and switches nothing.
      const before = JSON.stringify(ops.modeState()), look = await call("POST", "/mode/profiles/free/preview", owner, { settings: { minutes: 0, reserveRamMiB: 4096, reserveVramMiB: 1024, maxLight: 0 } });
      expect(look.json().preview).toMatchObject({ measured: { memory: { totalMiB: expect.any(Number) } }, light: { granted: false }, heavyNow: { granted: false }, running: [], models: [] }); expect(JSON.stringify(ops.modeState())).toBe(before);
      expect((await call("POST", "/mode/profiles/free/preview", {}, {})).statusCode).toBe(401); expect((await call("POST", "/mode/profiles/free/preview", owner, { settings: { minutes: -1 } })).statusCode).toBe(400);
      const rules = (body: unknown) => call("PUT", "/mode/watched-apps", owner, body as Record<string, unknown>);
      for (const bad of [{ blender: { gpuPercent: 0 } }, { blender: { cpuPercent: 101 } }, { blender: { kill: true } }, { maya: { gpuPercent: 5 } }, { blender: { holdWhenOpen: "yes" } }, []]) expect((await rules({ apps: ["Blender.exe"], rules: bad })).statusCode, JSON.stringify(bad)).toBe(400);
      expect((await rules({ apps: ["Blender.exe", "photoshop"], rules: { blender: { gpuPercent: 5, holdWhenOpen: true }, photoshop: {} }, releaseIdleModels: false })).json()).toMatchObject({ watchedApps: ["blender", "photoshop"], rules: { blender: { gpuPercent: 5, holdWhenOpen: true } }, releaseIdleModels: false, releases: [] });
      expect(ops.modeState().appRules).toEqual({ blender: { gpuPercent: 5, holdWhenOpen: true } }); expect((await rules({ apps: null })).json()).toMatchObject({ rules: {} });
      expect(profiles.profiles.find((profile: { id: string }) => profile.id === "graphics").settings.reserveRamMiB).not.toBe(15000);
    } finally {
      await ops.setManualMode(ops.registry.owner("test"), { mode: null });
      if (previous === undefined) delete process.env.SNARKROUTE_LAUNCHER_TOKEN;
      else process.env.SNARKROUTE_LAUNCHER_TOKEN = previous;
    }
  });

});
