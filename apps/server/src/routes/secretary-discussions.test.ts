import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAgentOps, type AgentOps } from "../agent-ops";
import { ActivityMonitor } from "../agent-ops/activity";
import { QuotaLedger } from "../agent-ops/quota-ledger";
import type { ExecutorAdapter } from "../agent-ops/executors";
import { registerAgentOpsRoutes } from "./agent-ops";

/** Only external inference is controlled. HTTP, authentication, queue, Acceptor, disk and mail are real. */
const executor: ExecutorAdapter = {
  id: "codex_cli", label: "controlled subscription",
  profile: { kinds: ["analysis", "text"], editsFiles: true, shell: false, maxContextTokens: 100_000, quality: "high", pause: "none", costTier: "subscription", order: 1 },
  probe: async () => ({ installed: true, authenticated: true, checkedAt: new Date().toISOString(), source: "test fixture" }),
  resourceRequest: () => ({ class: "light", cpuSlots: 1, ramMiB: 256 }),
  run: async context => {
    if (context.brief.startsWith("Independent")) {
      const data = JSON.parse(context.prompt.split("DATA\n")[1]);
      const ok = data.independentEvidence.length > 0 && data.independentEvidence.every((e: any) => e.ok && (data.originalRequest.startsWith("Publish a complete") ? JSON.parse(e.content).name && JSON.parse(e.content).bio : JSON.parse(e.content).answer));
      return { ok: true, message: "Controlled independent observation", summary: JSON.stringify({ decision: ok ? "accept" : "continue", reason: "Content read independently", nextStep: "Keep requirements", criteria: data.criteria.map((c: any) => ({ criterionId: c.id, status: ok ? "confirmed" : "missing", reason: "Observed content", evidenceIds: data.independentEvidence.filter((e: any) => e.criterionId === c.id).map((e: any) => e.id) })) }) };
    }
    if (!context.task.spec.idempotencyKey?.startsWith("secretary:discussion:")) return { ok: true, message: "Source task resumed", summary: "Source task resumed" };
    const packet = JSON.parse(await readFile(join(context.workdir!, "context.json"), "utf8"));
    await writeFile(join(context.workdir!, "reply.json"), JSON.stringify({ answer: `По вопросу «${packet.question.question}»: международная компиляция — программа показов нескольких работ. Исходный контекст: ${packet.question.note}. Ответ на: ${packet.messages.at(-1).text}` }));
    return { ok: true, message: "reply.json written", summary: "Ответ подготовлен по context.json" };
  }
};

describe("Secretary discussions through real HTTP", () => {
  let directory: string, ops: AgentOps, app: FastifyInstance, base: string, session: string;
  const row = { id: "171", date: "2026-11-09", agent: "Шорёк", question: "ADAF 2027: разрешить международные компиляции?", suggestions: "да / нет", note: "Возможны показы даже неотобранных работ; нужны отдельные права автора", answer: "", closed: false };
  let writes = 0;
  const inbox = { questions: async () => ({ questions: [row], pending: row.answer ? 0 : 1, checkedAt: new Date().toISOString() }), answer: async (_id: string, value: string) => { if (row.answer && row.answer !== value) throw new Error("conflict"); if (!row.answer) { row.answer = value; writes++; } return inbox.questions(); } };
  async function start() {
    const ledger = new QuotaLedger();
    ledger.recordQuotaReport("codex_cli", { source: "controlled test provider", windows: ["five_hour", "week"].map(id => ({ id, label: id, usedPercent: 1, resetsAt: new Date(Date.now() + 86_400_000).toISOString() })) });
    ops = await createAgentOps({ directory: join(directory, "data"), workspaceRoots: [directory], adapters: [executor], secretaryInbox: inbox, ledger, tickMs: 100,
      activity: new ActivityMonitor(async () => ({ at: new Date().toISOString(), ok: true, totalCpuPercent: 0, processes: [], renders: [] }), 60_000),
      telemetry: async () => ({ memory: { totalMiB: 65536, usedMiB: 8192, freeMiB: 57344 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
    app = Fastify(); registerAgentOpsRoutes(app, { ops: Promise.resolve(ops) }); base = await app.listen({ port: 0, host: "127.0.0.1" }); session = ops.registry.issueOwnerSession(60_000);
    ops.registry.app("tove", "Шорёк");
  }
  const path = "/api/agent-ops/secretary/discussions/sheet%3A171";
  async function call(url: string, payload?: unknown, token = session) {
    const response = await fetch(`${base}${url}`, { method: payload ? "POST" : "GET", headers: { ...(token ? { "x-snarkroute-owner-session": token } : {}), ...(payload ? { "Content-Type": "application/json" } : {}) }, body: payload ? JSON.stringify(payload) : undefined });
    return { status: response.status, body: await response.json() as any };
  }
  async function stop() { await app.close(); ops.close(); await ops.tasks.drain(); await ops.store.flush(); }
  beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), "secretary-http-")); await start(); });
  afterAll(async () => { await stop(); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

  it("discusses, passes independent acceptance, survives restart, and transmits one explicit decision", async () => {
    expect((await call(path, undefined, "")).status).toBe(403);
    const input = { text: "Объясни, пожалуйста, что означает условие про международные компиляции и какие у него последствия", requestKey: "http-message-1" };
    expect((await call(`${path}/messages`, input)).status).toBe(202);
    expect(row.answer).toBe("");
    await ops.secretary.tick();
    await vi.waitFor(async () => {
      await ops.secretary.tick();
      const turn = (await call(path)).body.discussion.turns[0];
      expect({ status: turn.status, detail: turn.status === "completed" ? "done" : turn.detail, task: turn.status === "completed" ? "done" : ops.tasks.get(turn.taskId)?.reason }).toEqual({ status: "completed", detail: "done", task: "done" });
    }, { timeout: 15_000, interval: 100 });
    const discussion = (await call(path)).body.discussion;
    expect(discussion.messages.at(-1).text).toContain("программа показов");
    const task = ops.tasks.get(discussion.turns[0].taskId)!;
    expect(task.state).toBe("verified"); expect(task.reviews?.at(-1)?.decision).toBe("accept"); expect(writes).toBe(0);
    expect((await call(`${path}/messages`, input)).body.discussion.messages).toEqual(discussion.messages);
    await stop(); await start();
    expect((await call(path)).body.discussion.messages).toEqual(discussion.messages);
    const decision = { answer: "Отказать в международных компиляциях", expectedQuestion: row.question };
    expect((await call(`${path}/decision`, decision)).status).toBe(200);
    const again = await call(`${path}/decision`, decision); expect(again.status).toBe(200);
    expect(writes).toBe(1); expect(row.answer).toBe(decision.answer);
    const letters = ops.mail.inbox(ops.registry.app("tove", "Шорёк")); expect(letters).toHaveLength(1); expect(letters[0].body).toContain("sheet%3A171");
    await stop(); await start();
    expect((await call(`${path}/decision`, decision)).status).toBe(200);
    expect(ops.mail.inbox(ops.registry.app("tove", "Шорёк"))).toHaveLength(1); expect(writes).toBe(1);
    expect((await call(`${path}/messages`, { text: "Ещё вопрос", requestKey: "after" })).status).toBe(409);
    const agent = ops.registry.issueAgentToken({ id: "app:tove", kind: "app", label: "Шорёк" }, 60_000);
    expect((await fetch(`${base}${path}`, { headers: { "x-snarkroute-agent-token": agent } })).status).toBe(200);
    expect((await fetch(`${base}${path}/decision`, { method: "POST", headers: { "x-snarkroute-agent-token": agent, "Content-Type": "application/json" }, body: JSON.stringify(decision) })).status).toBe(403);
  }, 30_000);

  it("persists the task's decision receipt atomically, including concurrent retries and restart", async () => {
    const workspace = join(directory, "source"); await mkdir(workspace);
    const { task } = await ops.tasks.submit(ops.registry.owner(), { goal: "Исходная задача для проверки передачи решения", workspace, requirements: { kind: "analysis" }, permissions: { fileWrite: false, shell: "none", network: false }, idempotencyKey: "original-task" });
    await ops.tasks.pause(task.id, ops.registry.owner()); await ops.tasks.drain();
    task.state = "blocked"; task.ownerReason = "owner_decision"; task.reason = "Какой вариант выбрать?"; await ops.store.saveTask(task);
    const key = `/api/agent-ops/secretary/discussions/${encodeURIComponent(`task:${task.id}`)}`;
    const payload = { answer: "Вариант 2", expectedQuestion: task.reason };
    const responses = await Promise.all([call(`${key}/decision`, payload), call(`${key}/decision`, payload)]);
    expect(responses.map(r => r.status)).toEqual([200, 200]); expect(task.ownerDecisions).toHaveLength(1);
    expect((await ops.tasks.events(task.id)).filter(e => e.type === "resolved")).toHaveLength(1);
    // Simulate losing the response AFTER task.json received the decision but BEFORE the
    // Secretary marked the handoff complete. The restored outbox must use the same receipt.
    const saved = await ops.store.readState<any>("secretary", {});
    saved.discussions[`task:${task.id}`].decision.delivery = "delivering";
    await ops.store.writeState("secretary", saved);
    await stop(); await start();
    await ops.secretary.tick();
    expect((await call(`${key}/decision`, payload)).status).toBe(200);
    expect(ops.tasks.get(task.id)?.ownerDecisions).toHaveLength(1);
    expect((await ops.tasks.events(task.id)).filter(e => e.type === "resolved")).toHaveLength(1);
  });
});
