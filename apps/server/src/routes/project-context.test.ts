import { mkdtemp, mkdir, readdir, readFile, rename, writeFile, rm, symlink, unlink } from "node:fs/promises";
import { execFileSync } from "node:child_process";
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
  const opened: string[] = [];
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
    registerAgentOpsRoutes(app, { ops: Promise.resolve(ops), codes, projectCatalog: async () => catalog, openFolder: path => { opened.push(path); } });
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

  it("keeps the owner's card: every field, its history and a restart; strangers and bad values change nothing", async () => {
    const save = (card: Record<string, unknown>, headers = owner) => call("project-card", { ...input(), card }, headers);
    const extra = join(root, "projects", "sound"), loose = join(root, "outside", "смета, 2.md"); await mkdir(extra, { recursive: true }); await writeFile(loose, "Итог: сто двадцать\nВторая строка");
    expect((await save({ status: "active" }, {})).statusCode).toBe(401); expect((await save({ status: "active" }, agent)).statusCode).toBe(403);
    for (const card of [{ status: "готов" }, { priority: "max" }, { deadline: "2027-02-30" }, { deadline: "завтра" }, { folders: ["sound"] }, { folders: [loose] }, { files: [extra] }, { files: [join(root, "нет.md")] }, { files: ["\\\\server\\share\\a.md"] }, { files: [join(work, ".env")] }, { apps: ["../x"] }, { title: "другое" }, { description: "x".repeat(4001) }, "text"])
      expect((await save(card as Record<string, unknown>)).statusCode, JSON.stringify(card).slice(0, 80)).toBe(400);
    expect((await call("project-context", input())).json().context.card).toEqual({ log: [] });
    const { card } = (await save({ description: "Фильм о маяке", status: "active", priority: "high", deadline: "2027-01-31", folders: [extra, extra.toUpperCase()], files: [loose], apps: ["boojum"] })).json();
    expect(card).toMatchObject({ status: "active", priority: "high", deadline: "2027-01-31", folders: [extra], files: [loose], apps: ["boojum"] }); expect(card.log).toHaveLength(7);
    const again = (await save({ priority: "", status: "active" })).json().card; expect(again.priority).toBeUndefined(); expect(again.log.at(-1)).toMatchObject({ field: "priority", from: "high" }); expect(again.log).toHaveLength(8);
    const { context } = (await call("project-context", input())).json();
    expect(context.entries.slice(0, 3).map((item: { label: string; source: string }) => [item.label, item.source])).toEqual([["Описание", "Карточка владельца"], ["Статус", "Карточка владельца"], ["Срок", "Карточка владельца"]]);
    expect(context.prompt).toContain("Фильм о маяке"); expect(context.prompt).toContain("1920×1080");
    expect(context.files[0]).toMatchObject({ path: loose, attached: true, kind: "document" });
    // Attached means named: the file is still where it was and nothing appeared in the project.
    expect(await readFile(loose, "utf8")).toContain("сто двадцать"); expect(await readdir(work)).not.toContain("смета, 2.md");
    const listed = await app.inject({ method: "GET", url: "/api/agent-ops/project-cards", headers: owner }); expect(listed.json().cards).toEqual({ p1: { status: "active", deadline: "2027-01-31" } });
    expect((await app.inject({ method: "GET", url: "/api/agent-ops/project-cards", headers: agent })).statusCode).toBe(403);
    expect((await call("project-card/open-folder", { projectId: "p1", folder: extra })).statusCode).toBe(200); expect((await call("project-card/open-folder", { projectId: "p1", folder: root })).statusCode).toBe(404); expect(opened.splice(0)).toEqual([extra]);
    // Work done in the second folder belongs to the project too.
    const { task } = await ops.tasks.submit(ops.registry.owner("test"), { workspace: extra, goal: "Звук маяка", dispatch: "manual" });
    expect((await call("project-context", input())).json().context.tasks.map((row: { id: string }) => row.id)).toContain(task.id);
  });

  it("previews, opens and searches materials by their place in the list only", async () => {
    const file = (action: string, name: string, headers = owner) => call("project-file", { ...input(), file: name, action }, headers);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XWZsAAAAASUVORK5CYII=", "base64");
    await writeFile(join(work, "кадр.png"), png); await writeFile(join(work, "сцена.blend"), "BLENDER"); await writeFile(join(work, "заметка.md"), "Свет холодный\nЁлка у воды\npassword=omit_this_value");
    expect((await file("preview", "кадр.png")).json()).toMatchObject({ mime: "image/png", data: png.toString("base64") });
    expect((await file("preview", "маяк.png")).json().note).toContain("не похоже"); expect((await file("preview", "сцена.blend")).json().note).toContain("нет");
    const text = (await file("preview", "заметка.md")).json(); expect(text.text).toContain("Свет холодный"); expect(text.text).not.toContain("omit_this_value");
    expect((await file("preview", "кадр.png", agent)).statusCode).toBe(403);
    expect((await file("open", "сцена.blend")).statusCode).toBe(200); expect(opened.splice(0)).toEqual([join(work, "сцена.blend")]);
    for (const name of ["../film-2/PROJECT.md", "private.txt", join(other, "PROJECT.md")]) for (const action of ["preview", "open", "show"]) expect((await file(action, name)).statusCode).toBe(404);
    const loose = join(root, "outside", "смета, 2.md"); expect((await file("preview", loose)).json().text).toContain("Итог");
    expect((await file("open", loose)).statusCode).toBe(200); expect(opened.splice(0)).toEqual([loose]);
    const script = join(root, "outside", "run.cmd"); await writeFile(script, "exit"); await call("project-card", { ...input(), card: { files: [loose, script] } });
    expect((await file("open", script)).statusCode).toBe(415); expect(opened).toEqual([]);
    const search = async (query: string, headers = owner) => call("project-search", { ...input(), query }, headers);
    expect((await search("елка")).json().found).toEqual([{ path: "заметка.md", line: 2, text: "Ёлка у воды" }]); expect((await search("сто двадцать")).json().found[0].path).toBe(loose);
    expect((await search("omit_this")).body).not.toContain("omit_this_value"); expect((await search("СЕКРЕТ ДРУГОГО")).json().found).toEqual([]);
    expect((await search("я")).statusCode).toBe(400); expect((await search("вода", agent)).statusCode).toBe(403);
    await rename(loose, loose + ".moved"); try { expect((await file("preview", loose)).statusCode).toBe(404); expect((await call("project-context", input())).json().context.files[0]).toMatchObject({ path: loose, missing: true }); } finally { await rename(loose + ".moved", loose); }
  });

  it("names the task that made a file, sums up runs and executors, and reads the project's own git", async () => {
    const { task } = await ops.tasks.submit(ops.registry.owner("test"), { workspace: work, goal: "Нарисовать кадр", dispatch: "manual" }), at = (minute: number) => `2026-12-20T10:${String(minute).padStart(2, "0")}:00.000Z`;
    task.attempts.push({ n: 1, executor: "codex_cli", model: "m", startedAt: at(0), endedAt: at(3), outcome: "failed", changedFiles: ["кадр.png"], baseline: { kind: "files", entries: { "PROJECT.md": "x" }, capturedAt: at(0) }, modelCalls: [{ at: at(1), provider: "p", model: "m", tier: "paid", ok: true, costUsd: 0.25 }] },
      { n: 2, executor: "claude_code", startedAt: at(5), endedAt: at(6), outcome: "succeeded", changedFiles: ["кадр.png", "../film-2/PROJECT.md"], baseline: { kind: "files", entries: { "PROJECT.md": "x", "кадр.png": "y" }, capturedAt: at(5) } });
    const state = task.state; task.state = "verified";
    try {
      const plain = (await call("project-context", input())).json().context;
      expect(plain.files.find((row: { path: string }) => row.path === "кадр.png")).toMatchObject({ origins: [{ taskId: task.id, attempt: 1, created: true }, { taskId: task.id, attempt: 2 }] });
      expect(plain.files.find((row: { path: string }) => row.path === "кадр.png")).not.toHaveProperty("tracked"); expect(plain.commits).toEqual([]);
      expect(plain.runs.slice(0, 2)).toMatchObject([{ n: 2, executor: "claude_code", outcome: "succeeded", minutes: 1, files: 2 }, { n: 1, executor: "codex_cli", minutes: 3 }]);
      expect(plain.executors).toEqual(expect.arrayContaining([expect.objectContaining({ executor: "claude_code", tasks: 1, attempts: 1, accepted: 1 }), expect.objectContaining({ executor: "codex_cli", accepted: 0 })]));
      expect(plain.money).toMatchObject({ recordedUsd: 0.25, priced: 1 });
      const git = (...args: string[]) => execFileSync("git", args, { cwd: work, encoding: "utf8" });
      git("init", "-q", "-b", "main"); for (const [key, value] of [["user.name", "Сергей"], ["user.email", "t@t"], ["core.autocrlf", "false"]]) git("config", key!, value!);
      git("add", "PROJECT.md", "заметка.md"); git("commit", "-qm", "Первая версия"); await writeFile(join(work, "заметка.md"), "Свет тёплый");
      const kept = (await call("project-context", input())).json().context, row = (name: string) => kept.files.find((item: { path: string }) => item.path === name);
      expect([row("PROJECT.md").tracked, row("PROJECT.md").changed, row("заметка.md").changed, row("кадр.png").tracked]).toEqual([true, false, true, false]);
      expect(kept.commits).toMatchObject([{ title: "Первая версия", author: "Сергей" }]);
    } finally { task.state = state; await rm(join(work, ".git"), { recursive: true, force: true, maxRetries: 5 }); }
  });

  it("lets nobody but the owner send, stop or merge: every write route of the dispatch, D-28", async () => {
    const source = await readFile(join(__dirname, "advanced-dispatch.ts"), "utf8");
    const routes = [...source.matchAll(/app\.(post|put)\(`\$\{ROOT\}\/([^`]+)`/g)].map(match => [match[1]!, match[2]!] as const);
    // An agent may prepare, edit its own text and ask for a second check of its own task. Nothing here starts work.
    const open = ["handoff/prepare", "tasks/:id/handoff/prompt", "tasks/:id/handoff/continuation", "tasks/:id/handoff/copied", "tasks/:id/recheck"];
    expect(routes.length).toBeGreaterThan(14); for (const path of open) expect(routes.map(route => route[1])).toContain(path);
    const made = await call("handoff/prepare", { title: "Задание агента", prompt: "Сделай", doneCriteria: ["готово"] }, agent), id = made.json().taskId as string; expect(made.statusCode).toBe(201);
    for (const [method, path] of routes) for (const [headers, code] of [[{}, 401], [agent, 403]] as const) {
      const response = await app.inject({ method: method.toUpperCase() as "POST", url: "/api/agent-ops/" + path.replace("tasks/:id", "tasks/" + id).replace(":id", "codex_cli"), headers, payload: { ...input(), action: "show", file: "маяк.png", query: "маяк", executor: "codex_cli", model: "default", requestKey: "key-1234567890", text: "x" } });
      if (code === 401 || !open.includes(path)) expect([401, 403, 404], `${method} ${path} ${response.body}`).toContain(response.statusCode);
    }
    const task = ops.tasks.get(id)!; expect(task.attempts).toEqual([]); expect(task.handoff?.dispatches ?? []).toEqual([]); expect(["paused", "cancelled"]).toContain(task.state);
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
