import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentOps, type AgentOps } from "../agent-ops";
import { ActivityMonitor } from "../agent-ops/activity";
import { QuotaLedger } from "../agent-ops/quota-ledger";
import type { ExecutorAdapter, ExecutorRunContext } from "../agent-ops/executors";
import { registerAgentOpsRoutes } from "./agent-ops";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

/** Only the executor is controlled. The Acceptor, the wiring of createAgentOps, HTTP, the Secretary and the disk are real. */
describe("a question in the answer.md of an accepted standalone task (YuE2-Studio, 27.12.2026)", () => {
  let directory: string, workspace: string, ops: AgentOps, app: FastifyInstance, runs: ExecutorRunContext[], report: string;
  const executor: ExecutorAdapter = {
    id: "codex_cli", label: "controlled", profile: { kinds: ["code_edit", "analysis", "text"], editsFiles: true, shell: true, maxContextTokens: 100_000, quality: "high", pause: "none", costTier: "subscription", order: 1 },
    probe: async () => ({ installed: true, authenticated: true, checkedAt: new Date().toISOString(), source: "fixture" }),
    resourceRequest: () => ({ class: "light", cpuSlots: 1, ramMiB: 1 }),
    run: async context => {
      runs.push(context);
      await writeFile(join(context.workdir!, "answer.md"), `# Этап готов\n\n${report}\n`);
      await writeFile(join(context.workdir!, `stage-${runs.length}.txt`), "готово");
      return { ok: true, message: "ok", summary: "Отчёт в answer.md" };
    }
  };
  async function start() {
    const ledger = new QuotaLedger();
    ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: ["five_hour", "week"].map(id => ({ id, label: id, usedPercent: 1, resetsAt: new Date(Date.now() + 86_400_000).toISOString() })) });
    ops = await createAgentOps({ directory: join(directory, "data"), workspaceRoots: [directory], adapters: [executor], ledger, tickMs: 50,
      activity: new ActivityMonitor(async () => ({ at: new Date().toISOString(), ok: true, totalCpuPercent: 0, processes: [], renders: [] }), 60_000),
      telemetry: async () => ({ memory: { totalMiB: 65536, usedMiB: 8192, freeMiB: 57344 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
    app = Fastify(); registerAgentOpsRoutes(app, { ops: Promise.resolve(ops) }); await app.ready();
  }
  async function stop() { await app.close(); ops.close(); await ops.tasks.drain(); await ops.store.flush(); }
  const call = async (method: "GET" | "POST", url: string, payload?: Record<string, unknown>) => {
    const response = await app.inject({ method, url: `/api/agent-ops${url}`, headers: { "x-snarkroute-owner-session": ops.registry.issueOwnerSession(60_000) }, ...(payload ? { payload } : {}) });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const questions = async () => (await call("GET", "/owner-questions")).questions as Array<{ id: string; reason: string; ownerReason: string; discussionKey: string }>;
  const card = async (id: string) => (await call("GET", "/status")).tasks.find((task: { id: string }) => task.id === id).view;
  const submit = (goal: string) => ops.tasks.submit(ops.registry.owner(), { goal, workspace, checks: [{ type: "file_contains", path: "answer.md", text: "Этап готов" }] });
  const settled = (id: string, state: string) => vi.waitFor(() => { const task = ops.tasks.get(id)!; expect(task.state, task.reason).toBe(state); }, { timeout: 20_000, interval: 50 });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "accepted-question-")); workspace = join(directory, "work"); await mkdir(workspace);
    runs = []; report = "НУЖЕН ВЛАДЕЛЕЦ: owner_decision: Вариант А или Б?"; await start();
  });
  afterEach(async () => { await stop(); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

  it("reaches the owner's window and the card, takes the answer, goes on with it and is never asked twice", async () => {
    const { task } = await submit("Испытать программу: сначала смета, после ответа прогон");
    await settled(task.id, "blocked");
    const [question] = await questions();
    expect(question).toMatchObject({ id: task.id, ownerReason: "owner_decision" });
    expect(question!.reason).toContain("Вариант А или Б?");
    expect(await card(task.id)).toMatchObject({ status: "decision", needsOwner: true, action: { kind: "answer", label: "Ответить" } });
    expect(await readFile(join(workspace, "answer.md"), "utf8")).toContain("НУЖЕН ВЛАДЕЛЕЦ");

    // The question outlives a restart without an answer, as the same single question.
    await stop(); await start();
    expect((await questions()).map(item => item.id)).toEqual([task.id]);

    await call("POST", `/owner-questions/${task.id}`, { action: "answer", note: "Вариант Б, замеры ночью", discussionKey: (await questions())[0]!.discussionKey });
    // The executor leaves the very same line in its report: it has been answered and must not come back.
    await settled(task.id, "verified");
    expect(runs).toHaveLength(2);
    expect(runs[1]!.prompt).toContain("Вариант Б, замеры ночью");
    expect(ops.tasks.get(task.id)!.ownerDecisions?.at(-1)?.answer).toContain("Вариант Б, замеры ночью");
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(await questions()).toEqual([]);

    await stop(); await start();
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(await questions()).toEqual([]);
    expect(ops.tasks.get(task.id)!.state).toBe("verified");
    expect(runs).toHaveLength(2);
  });

  it("asks the next stage's new question, however many stages there are", async () => {
    const { task } = await submit("Работа в несколько этапов");
    for (const stage of [1, 2, 3, 4]) {
      await settled(task.id, "blocked");
      expect(ops.tasks.get(task.id)!.reason).toContain(stage === 1 ? "Вариант А или Б?" : `Вопрос этапа ${stage}?`);
      report = stage === 4 ? "Вопросов больше нет." : `НУЖЕН ВЛАДЕЛЕЦ: owner_decision: Вопрос этапа ${stage + 1}?`;
      await call("POST", `/owner-questions/${task.id}`, { action: "answer", note: `Ответ ${stage}`, discussionKey: (await questions())[0]!.discussionKey });
      await vi.waitFor(() => expect(runs).toHaveLength(stage + 1), { timeout: 20_000, interval: 50 });
    }
    await settled(task.id, "verified");
  });

  it("leaves an accepted report without a question, or with a technical one, alone", async () => {
    report = "НУЖЕН ВЛАДЕЛЕЦ: не_работает_тест: почини";
    const { task } = await submit("Обычная работа");
    await settled(task.id, "verified");
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(await questions()).toEqual([]);
    expect(await card(task.id)).toMatchObject({ status: "done", needsOwner: false });
  });
});

describe("the dispatcher is still starting", () => {
  it("tells a page so at once, lets agents and changes wait for the start, and then answers as usual", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ops-loading-"));
    const ops = await createAgentOps({ directory, workspaceRoots: [directory], adapters: [], automaticTaskProcessing: false, ledger: new QuotaLedger(),
      activity: new ActivityMonitor(async () => ({ at: new Date().toISOString(), ok: true, totalCpuPercent: 0, processes: [], renders: [] }), 60_000),
      telemetry: async () => ({ memory: { totalMiB: 32768, usedMiB: 1000, freeMiB: 31768 }, cpuCount: 8, capturedAt: new Date().toISOString() }) });
    let ready!: (value: AgentOps) => void;
    const app = Fastify(); registerAgentOpsRoutes(app, { ops: new Promise<AgentOps>(resolve => { ready = resolve; }), loadingAfterMs: 30 });
    const session = { "x-snarkroute-owner-session": ops.registry.issueOwnerSession(60_000) };
    try {
      const early = await app.inject({ method: "GET", url: "/api/agent-ops/status", headers: session });
      expect(early.statusCode).toBe(503);
      expect(early.json()).toMatchObject({ ok: false, code: "AGENT_OPS_LOADING", error: "Диспетчер загружается." });
      let answered = 0;
      const agent = app.inject({ method: "GET", url: "/api/agent-ops/status", headers: { "x-snarkroute-agent-token": ops.registry.issueAgentToken({ id: "app:tove", kind: "app", label: "Tove" }, 60_000) } }).then(response => { answered++; return response; });
      const change = app.inject({ method: "PUT", url: "/api/agent-ops/mode", headers: session, payload: { mode: "free" } }).then(response => { answered++; return response; });
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(answered).toBe(0);
      ready(ops);
      expect((await agent).json().identity).toMatchObject({ id: "app:tove" });
      expect((await change).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/api/agent-ops/status", headers: session })).json().identity.kind).toBe("owner");
      // Being fast does not make it lenient: a wrong session is still refused.
      expect((await app.inject({ method: "GET", url: "/api/agent-ops/status", headers: { "x-snarkroute-owner-session": "owner.forged" } })).statusCode).toBe(401);
    } finally { ready(ops); await app.close(); ops.close(); await ops.store.flush(); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
});
