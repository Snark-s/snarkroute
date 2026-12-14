import { mkdtemp, mkdir, writeFile, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgentOps, type AgentOps } from "../agent-ops";
import { ActivityMonitor } from "../agent-ops/activity";
import { OwnerLoginCodes, registerAgentOpsRoutes } from "./agent-ops";

describe("project context in the existing manual handoff", () => {
  let root: string, work: string, other: string, nested: string, ops: AgentOps;
  const app = Fastify();
  const codes = new OwnerLoginCodes();
  const catalog: Array<{ id: string; path: string; title: string }> = [];
  let owner: Record<string, string>, agent: Record<string, string>, priorId: string;
  const call = (url: string, payload: Record<string, unknown>, headers = owner) =>
    app.inject({ method: "POST", url: "/api/agent-ops/" + url, headers, payload });
  const input = () => ({ title: "Заставка", prompt: "Подготовь заставку маяк", projectId: "p1", workspace: work });
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "project-context-"));
    work = join(root, "projects", "film");
    nested = join(work, "assets");
    other = join(root, "projects", "film-2");
    for (const [id, path] of [["p1", work], ["p2", other], ["p3", nested], ["outside", join(root, "outside")]]) {
      await mkdir(path, { recursive: true });
      catalog.push({ id, path, title: "Одинаковое название" });
      await writeFile(join(path, "snark.library.json"), JSON.stringify({ id, format: "snarkroute.library", canvas: "canvas.json" }));
    }
    await writeFile(join(work, "PROJECT.md"), "# Описание\nЗаставка\n# Требования\n1920×1080, PNG, имя beacon_NN\n# Принятые решения\nТолько охра\n# Отклонено\nНе брать фиолетовый\n");
    await writeFile(join(work, "canvas.json"), JSON.stringify({ format: "snarkroute.canvas", nodes: [{ id: "card", type: "image", nodePath: "nodes/card" }] }));
    await writeFile(join(work, "маяк.orp.json"), "{}");
    await writeFile(join(work, "маяк.png"), "not sent");
    await writeFile(join(work, "private.txt"), "never include files by default");
    await writeFile(join(work, "README.md"), "password=omit_this_value");
    await writeFile(join(nested, "foreign.png"), "other");
    await writeFile(join(other, "PROJECT.md"), "СЕКРЕТ ДРУГОГО ПРОЕКТА");
    ops = await createAgentOps({
      directory: join(root, "queue"), workspaceRoots: [join(root, "projects")], adapters: [], automaticTaskProcessing: false,
      activity: new ActivityMonitor(async () => ({ at: new Date().toISOString(), ok: true, totalCpuPercent: 0, processes: [], renders: [] }), 60_000),
    });
    const user = ops.registry.owner("test");
    for (const workspace of [nested, other, work]) {
      const { task } = await ops.tasks.submit(user, { workspace, goal: workspace === work ? "Макет маяк" : "Чужая работа", dispatch: "manual" });
      priorId = task.id;
    }
    await ops.knowledge.note(user, { taskId: priorId, kind: "lesson", title: "Маяк", text: "Сохранять зерно" });
    await ops.knowledge.note(user, { kind: "lesson", title: "Маяк", text: "Посторонняя заметка" });
    registerAgentOpsRoutes(app, { ops: Promise.resolve(ops), codes, projectCatalog: async () => catalog });
    await app.ready();
    owner = { "x-snarkroute-owner-session": (await call("owner-session", { code: codes.issue() }, {})).json().session };
    agent = { "x-snarkroute-agent-token": ops.registry.issueAgentToken({ id: "app:sample", kind: "app", label: "sample" }, 60_000) };
  });
  afterAll(async () => {
    await app.close();
    ops?.close();
    await ops?.tasks.drain();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it("rejects guests, other agents, ambiguous registrations and mismatched paths before submission", async () => {
    const count = ops.tasks.list().length;
    for (const route of ["project-context", "handoff/prepare"]) {
      expect((await call(route, input(), {})).statusCode).toBe(401);
      expect((await call(route, input(), agent)).statusCode).toBe(403);
      expect((await call(route, { ...input(), projectId: "gone" })).statusCode).toBe(404);
      expect((await call(route, { ...input(), workspace: other })).statusCode).toBe(409);
      expect((await call(route, { ...input(), projectId: "outside", workspace: join(root, "outside") })).statusCode).toBe(403);
      catalog.push({ ...catalog[0], path: other });
      try { expect((await call(route, input())).statusCode).toBe(409); } finally { catalog.pop(); }
    }
    expect(ops.tasks.list()).toHaveLength(count);
  });

  it("selects bounded sources, preserves attribution and keeps project evidence separate", async () => {
    const snapshot = await call("project-context", input());
    expect(snapshot.statusCode).toBe(200);
    const { context } = snapshot.json();
    expect(context.project.id).toBe("p1");
    expect(context.tasks.map((row: { id: string }) => row.id)).toEqual([priorId]);
    for (const text of ["1920×1080", "beacon_NN", "охра", "фиолетовый", "PROJECT.md:", "маяк.png", "маяк.orp.json", "canvas.json", priorId, "Сохранять зерно"]) {
      expect(context.prompt).toContain(text);
    }
    expect(snapshot.body).not.toMatch(/omit_this_value|Посторонняя|Чужая|foreign\.png|never include|СЕКРЕТ ДРУГОГО/);
    expect(context.prompt.length).toBeLessThanOrEqual(8000);
  });

  it("persists one immutable first version on retry and keeps plain tasks unchanged", async () => {
    const payload = { ...input(), idempotencyKey: "draft-one", context: "forged client data" };
    const answers = await Promise.all([call("handoff/prepare", payload), call("handoff/prepare", payload)]);
    expect(answers.map(r => r.statusCode).sort()).toEqual([200, 201]);
    const task = ops.tasks.get(answers[0].json().taskId)!;
    expect(task.spec).toMatchObject({ projectId: "p1", workspace: work, dispatch: "manual" });
    expect(task.handoff?.prompts).toHaveLength(1);
    const first = ops.tasks.handoffView(task).prompt.text;
    expect(first).toContain("Только охра");
    expect(first).not.toContain("forged client data");
    expect(task.spec.goal).not.toContain("Только охра");
    await writeFile(join(work, "DECISIONS.md"), "Проверить версию экспорта");
    expect((await call("handoff/prepare", payload)).json().taskId).toBe(task.id);
    expect(ops.tasks.handoffView(task).prompt.text).toBe(first);
    const plain = await call("handoff/prepare", { title: "Без проекта", prompt: "Как было", workspace: work });
    expect(ops.tasks.get(plain.json().taskId)?.spec.handoff?.prompt).toBe("Как было");
  });

  it("exports only routes in the selected project to the owner", async () => {
    const route = "project-route";
    const request = { ...input(), file: "маяк.orp.json" };
    expect((await call(route, request, {})).statusCode).toBe(401);
    expect((await call(route, request, agent)).statusCode).toBe(403);
    for (const file of ["../film-2/PROJECT.md", "assets/foreign.png", "README.md", "private.txt", join(other, "PROJECT.md")]) {
      expect((await call(route, { ...request, file })).statusCode).toBe(404);
    }
    const response = await call(route, request);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ filename: "маяк.orp.json", text: "{}" });
  });

  it("does not rebind a receipt or read another folder on retry", async () => {
    const payload = { ...input(), title: "Следующая версия", idempotencyKey: "persistent-project-receipt" };
    const first = await call("handoff/prepare", payload);
    expect(first.statusCode).toBe(201);
    const original = catalog.shift()!;
    try {
      const next = await call("handoff/prepare", payload);
      expect(next.statusCode).toBe(200);
      expect(next.json().taskId).toBe(first.json().taskId);
      const wrong = await call("handoff/prepare", { ...payload, workspace: other, projectId: "p2" });
      expect(wrong.statusCode).toBe(409);
    } finally { catalog.unshift(original); }
  });

  it("finds requirements among large asset sets without traversing the entire store", async () => {
    await mkdir(join(work, "materials"));
    await Promise.all(Array.from({ length: 170 }, (_, i) => writeFile(join(work, "materials", i + ".png"), "")));
    const { context } = (await call("project-context", input())).json();
    expect(context.files.length).toBeLessThanOrEqual(96);
    expect(context.warnings.join(" ")).toContain("предел");
    expect(context.prompt).toContain("beacon_NN");
  });

  it("includes the last attempt without leaking raw errors or calling the work accepted", async () => {
    const prior = ops.tasks.get(priorId)!;
    prior.attempts.push({ n: 1, executor: "fixture-review", startedAt: prior.updatedAt, endedAt: prior.updatedAt,
      outcome: "failed", error: "PRIVATE_ATTEMPT_LOG" });
    try {
      const { context } = (await call("project-context", input())).json();
      const row = context.tasks.find((item: { id: string }) => item.id === priorId);
      expect(row).toMatchObject({ attempts: 1, executor: "fixture-review", outcome: "failed" });
      expect(row.result).toBeUndefined();
      expect(context.prompt).toContain("попыток 1 · fixture-review · failed");
      expect(JSON.stringify(context)).not.toContain("PRIVATE_ATTEMPT_LOG");
      expect(context.prompt).not.toContain("Принятый результат [" + priorId + "]");
    } finally { prior.attempts.pop(); }
  });

  it("reports broken sources and never follows a directory link or reads a large document", async () => {
    await writeFile(join(work, "canvas.json"), "{");
    await writeFile(join(work, "BRIEF.md"), "DO_NOT_EXPAND".repeat(20_000));
    await symlink(other, join(work, "docs"), "junction");
    try {
      const response = await call("project-context", input());
      expect(response.statusCode).toBe(200);
      expect(response.json().context.warnings.length).toBeGreaterThan(0);
      expect(response.body).not.toMatch(/DO_NOT_EXPAND|СЕКРЕТ ДРУГОГО/);
      expect(response.json().context.prompt).toContain("Только охра");
    } finally { await unlink(join(work, "docs")); }
  });
});
