import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAgentOps, type AgentOps } from "../agent-ops";
import { ActivityMonitor } from "../agent-ops/activity";
import { AgentOpsStore } from "../agent-ops/store";
import type { AgentTask } from "../agent-ops/types";
import { OwnerLoginCodes, registerAgentOpsRoutes } from "./agent-ops";

describe("Secretary attention in an isolated queue", () => {
  const app = Fastify();
  const api = "/api/agent-ops/";
  const at = "2026-10-10T10:00:00.000Z";
  const goalId = "g-20261010-00000000";
  let root: string, ops: AgentOps, owner: Record<string, string>, agent: Record<string, string>;
  const get = (path: string, headers = owner) => app.inject({ method: "GET", url: api + path, headers: { ...headers } });
  const post = (path: string, payload: Record<string, unknown>, headers = owner) =>
    app.inject({ method: "POST", url: api + path, payload, headers: { ...headers } });
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "attention-"));
    const store = new AgentOpsStore(root);
    await store.writeState("goals", { goals: Array.from({ length: 501 }, (_, n) => ({
      id: "g-20261010-" + String(n).padStart(8, "0"), title: "Пример " + n, createdBy: "owner",
      priority: n ? 50 : 1, state: "active", createdAt: at, updatedAt: at, source: "workshop",
      ownerQuestion: n ? undefined : { text: "Выбрать формат?", at, by: "owner", reason: "owner_decision" },
    })) });
    await store.flush();
    ops = await createAgentOps({ directory: root, workspaceRoots: [root], adapters: [], automaticTaskProcessing: false,
      activity: new ActivityMonitor(async () => ({ at, ok: true, totalCpuPercent: 0, processes: [], renders: [] }), 60_000) });
    const codes = new OwnerLoginCodes();
    registerAgentOpsRoutes(app, { ops: Promise.resolve(ops), codes });
    await app.ready();
    owner = { "x-snarkroute-owner-session": (await post("owner-session", { code: codes.issue() }, {})).json().session };
    agent = { "x-snarkroute-agent-token": ops.registry.issueAgentToken({ id: "app:sample", kind: "app", label: "sample" }, 60_000) };
  });
  afterAll(async () => {
    await app.close();
    ops?.close();
    await ops?.tasks.drain();
    await ops?.store.flush();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it("denies guest and unrelated agent access", async () => {
    expect((await get("owner-questions", {})).statusCode).toBe(401);
    expect((await get("owner-questions", agent)).statusCode).toBe(403);
    for (const path of ["secretary", "secretary/discussions"])
      expect((await get(path, {})).statusCode, path).toBe(403);
  });
  it("finds the 501st blocked task and distinguishes a partial store from an empty queue", async () => {
    const task = { id: "t-20261010-1234abcd", spec: { goal: "План", projectId: "pr-test" },
      state: "blocked", attempts: [], chain: { rootTaskId: "t-20261010-1234abcd" }, agentId: "owner",
      ownerReason: "owner_decision", reason: "Выбрать срок?", updatedAt: at, ownerQuestionAt: at } as unknown as AgentTask;
    const rows = [...Array(500).fill({ state: "blocked", spec: {} }), task];
    const list = vi.spyOn(ops.tasks, "list").mockImplementation(filter => rows.slice(0, filter?.limit));
    const issues = vi.spyOn(ops.tasks, "startupIssues").mockReturnValue({ directory: 0, invalid: 1, unreadable: 0 });
    try {
      const response = (await get("owner-questions")).json();
      expect(response.questions, JSON.stringify(response).slice(0, 140)).toEqual([expect.objectContaining({ id: task.id, projectId: "pr-test" })]);
      expect(response.incomplete).toBe(true);
    } finally { list.mockRestore(); issues.mockRestore(); }
  });
  it("finds a low priority goal beyond the list cap and binds messages and delivery to one revision", async () => {
    const question = async () => (await get("owner-questions")).json().goalQuestions[0];
    const first = await question();
    expect(first?.goalId).toBe(goalId);
    const path = (key: string) => "secretary/discussions/" + encodeURIComponent(key);
    const old = path(first.discussionKey);
    expect((await get(old, {})).statusCode).toBe(403);
    expect((await post(old + "/messages", { text: "Уточни детали", requestKey: "one" })).statusCode).toBe(202);
    expect((await question()).text).toBe(first.text);
    const replacement = "Выбрать цвет?";
    expect((await post("goals/" + goalId + "/ask", { reason: "owner_decision", text: replacement })).statusCode).toBe(200);
    expect((await post(old + "/decision", { answer: "PDF", expectedQuestion: first.text })).statusCode).toBe(409);
    expect((await get(old)).json().discussion.messages).toHaveLength(1);
    const current = path((await question()).discussionKey);
    expect(current).not.toBe(old);
    const input = { answer: "Зелёный", expectedQuestion: replacement };
    expect((await post(current + "/decision", input, agent)).statusCode).toBe(403);
    expect((await post(current + "/decision", { ...input, answer: "X".repeat(4001) })).statusCode).toBe(400);
    for (let i = 0; i < 2; i++) {
      const response = await post(current + "/decision", input);
      expect(response.json().discussion.decision.delivery).toBe("delivered");
    }
    expect(await question()).toBeUndefined();
    expect((await get("goals/" + goalId)).json().goal.ownerAnswers).toHaveLength(1);
    expect((await post(current + "/decision", { ...input, answer: "Синий" })).statusCode).toBe(409);
    expect((await get("secretary/discussions?q=" + encodeURIComponent("уточни"))).json().discussions.map((d: { key: string }) => d.key)).toEqual([first.discussionKey]);
  });
});
