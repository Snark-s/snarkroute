import { mkdtemp, link, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgentOps, type AgentOps } from "../agent-ops";
import { ActivityMonitor } from "../agent-ops/activity";
import { OwnerLoginCodes, registerAgentOpsRoutes } from "./agent-ops";

describe("manual handoff inputs", () => {
  const app = Fastify();
  let root: string, ops: AgentOps, owner: Record<string,string>, agent: Record<string,string>;
  const post = (payload: Record<string,unknown>, headers = owner) => app.inject({ method: "POST",
    url: "/api/agent-ops/handoff/prepare", payload, headers });
  const file = { name: "Материалы/план.txt", data: Buffer.from("текст для работы").toString("base64") };
  const body = { title: "Сводка", prompt: "Прочитай план", attachments: [file], links: ["https://example.org/plan"] };
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "handoff-files-"));
    ops = await createAgentOps({ directory: root, workspaceRoots: [root], adapters: [], automaticTaskProcessing: false,
      activity: new ActivityMonitor(async () => ({ at: new Date().toISOString(), ok: true, totalCpuPercent: 0, processes: [], renders: [] }), 60_000) });
    const codes = new OwnerLoginCodes();
    registerAgentOpsRoutes(app, { ops: Promise.resolve(ops), codes });
    await app.ready();
    const login = await app.inject({ method: "POST", url: "/api/agent-ops/owner-session", payload: { code: codes.issue() } });
    owner = { "x-snarkroute-owner-session": login.json().session };
    agent = { "x-snarkroute-agent-token": ops.registry.issueAgentToken({ id: "app:sample", kind: "app", label: "sample" }, 60_000) };
  });
  afterAll(async () => {
    await app.close();
    ops?.close();
    await ops?.tasks.drain();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it("checks identity before receiving attachments", async () => {
    expect((await post(body, {})).statusCode).toBe(401);
    expect((await post(body, agent)).statusCode).toBe(403);
  });
  it("rejects hidden files, traversal, malformed bytes, invalid links and oversized sets before publication", async () => {
    const before = ops.tasks.list().length;
    const bad = ["../plan.txt", "C:\\plan.txt", "a/../x.png", ".env", ".git/config.txt", "job.cmd", "bad\nname.md"];
    for (const attachments of [...bad.map(name => [{ ...file, name }]), [{ ...file, data: "*invalid" }],
      [{ ...file, name: "fake.png" }], [file, file], Array(13).fill(file)]) {
      expect((await post({ ...body, attachments })).statusCode).toBe(400);
    }
    for (const url of ["javascript:void(0)", "file:///x", "https://a:b@example.org/", "not a link"]) {
      expect((await post({ ...body, links: [url] })).statusCode).toBe(400);
    }
    expect((await post({ ...body, attachments: [{ ...file, data: Buffer.alloc(8*1024*1024+1).toString("base64") }] })).statusCode).toBe(413);
    expect(ops.tasks.list()).toHaveLength(before);
  });
  it("persists inputs once, preserves the deadline and never embeds the upload bytes in the manifest", async () => {
    const deadline = new Date(Date.now() + 86400000).toISOString();
    const payload = { ...body, title: "Проверка файла", idempotencyKey: "draft-1", deadline, priority: "high", doneCriteria: ["Две главы"] };
    const replies = await Promise.all([post(payload), post(payload)]);
    expect(replies.map(r => r.statusCode).sort()).toEqual([200, 201]);
    const task = ops.tasks.get(replies[0].json().taskId)!;
    expect(task.spec).toMatchObject({ deadline, priority: 70, dispatch: "manual", acceptance: ["Две главы"] });
    expect(task.state).toBe("paused");
    expect(task.attempts).toEqual([]);
    const dir = ops.store.taskDirectory(task.id);
    const path = task.spec.inputs![0];
    expect(relative(join(dir, "inputs"), path)).toMatch(/^\d+\.txt$/);
    expect(await readFile(path, "utf8")).toBe("текст для работы");
    expect(await readdir(join(dir, "inputs"))).toHaveLength(1);
    const prompt = ops.tasks.handoffView(task).prompt.text;
    for (const part of [path, file.name, body.links[0]]) expect(prompt).toContain(part);
    expect(await readFile(join(dir, "task.json"), "utf8")).not.toContain(file.data);
    expect((await post({ ...payload, attachments: [{ ...file, name: "changed.txt" }] })).statusCode).toBe(409);
  });
  it("does not silently drop invalid deadlines or long criteria", async () => {
    for (const patch of [{ deadline: "позже" }, { deadline: "2020-01-01T00:00:00.000Z" }, { doneCriteria: ["я".repeat(1001)] }]) {
      expect((await post({ ...body, title: "Ошибки условий", ...patch })).statusCode).toBe(400);
    }
  });

  it("searches visible work by day and actual Claude attempt, without counting later edits", async () => {
    const day = "2026-07-02T00:00:00.000Z", end = "2026-07-03T00:00:00.000Z";
    const { task } = await ops.tasks.submit(ops.registry.owner("test"), { goal: "Работа за день", dispatch: "manual" });
    task.updatedAt = "2026-07-02T22:10:00.000Z";
    task.attempts = [
      { n: 1, executor: "claude", startedAt: "2026-07-01T23:00:00.000Z", endedAt: day, changedFiles: ["kept.txt"] },
      { n: 2, executor: "codex", startedAt: day, changedFiles: ["not-claude.txt"] },
      { n: 3, executor: "claude", startedAt: end, changedFiles: ["tomorrow.txt"] },
    ];
    const load = (scope: string, headers = owner) => app.inject({ method: "GET", headers,
      url: "/api/agent-ops/tasks?view=commands&from=" + day + "&until=" + end + "&scope=" + scope });
    expect((await load("claude", agent)).statusCode).toBe(403);
    expect((await load("unknown")).statusCode).toBe(400);
    const response = await load("claude");
    expect(response.statusCode).toBe(200);
    expect(response.json().tasks).toEqual([expect.objectContaining({ id: task.id, changes: ["kept.txt"] })]);
    expect(response.body).not.toMatch(/not-claude|tomorrow|permissions/);
    expect((await load("yesterday")).json().tasks[0].id).toBe(task.id);
  });

  it("previews only recorded media from a verified task inside its allowed folder", async () => {
    const { task } = await ops.tasks.submit(ops.registry.owner("test"), { goal: "Медиа", workspace: root, dispatch: "manual" });
    const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XWZsAAAAASUVORK5CYII=", "base64");
    await writeFile(join(root, "preview.png"), bytes);
    await writeFile(join(root, "broken.png"), "invalid");
    await link(join(root, "preview.png"), join(root, "linked.png"));
    await writeFile(join(root, "valid.png"), bytes);
    Object.assign(task, { result: { changedFiles: ["valid.png", "../bad.png", "linked.png", "broken.png"] } });
    const load = (index: string, headers = owner) => app.inject({ method: "GET", headers,
      url: "/api/agent-ops/tasks/" + task.id + "/media-result?index=" + index });
    expect((await load("0", {})).statusCode).toBe(401);
    expect((await load("0", agent)).statusCode).toBe(403);
    expect((await load("0")).statusCode).toBe(404);
    task.state = "verified";
    const response = await load("0");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ mime: "image/png", data: bytes.toString("base64") });
    for (const index of ["1","2","3","4","valid.png","-1"]) expect((await load(index)).statusCode).toBe(404);
  });
});
