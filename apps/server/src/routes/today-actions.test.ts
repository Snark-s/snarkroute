import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgentOps, type AgentOps } from "../agent-ops";
import { ActivityMonitor } from "../agent-ops/activity";
import { OwnerLoginCodes, registerAgentOpsRoutes } from "./agent-ops";

describe("results and materials for the owner", () => {
  let root: string, queue: string, ops: AgentOps, owner: Record<string, string>, agent: Record<string, string>;
  const app = Fastify(), codes = new OwnerLoginCodes(), opened: string[] = [], catalog: Array<{ id: string; path: string; title: string }> = [];
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const call = (method: "GET" | "POST", url: string, headers = owner, payload?: Record<string, unknown>) => app.inject({ method, url: "/api/agent-ops/" + url, headers, ...(payload ? { payload } : {}) });
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "today-actions-")); await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs/brief.md"), "первая версия\n"); await writeFile(join(root, "note.txt"), "было\n");
    git("init", "-q", "-b", "main"); for (const [key, value] of [["user.name", "t"], ["user.email", "t@t"], ["core.autocrlf", "false"]]) git("config", key!, value!);
    git("add", "."); git("commit", "-qm", "Первая версия"); await writeFile(join(root, "docs/brief.md"), "вторая версия\n"); git("commit", "-qam", "Вторая версия");
    ops = await createAgentOps({ directory: (queue = await mkdtemp(join(tmpdir(), "today-queue-"))), workspaceRoots: [root], adapters: [], automaticTaskProcessing: false,
      activity: new ActivityMonitor(async () => ({ at: new Date().toISOString(), ok: true, totalCpuPercent: 0, processes: [], renders: [] }), 60_000) });
    catalog.push({ id: "lib", path: root, title: "Проект" });
    registerAgentOpsRoutes(app, { ops: Promise.resolve(ops), codes, projectCatalog: async () => catalog, openFolder: path => { opened.push(path); } });
    await app.ready();
    owner = { "x-snarkroute-owner-session": (await call("POST", "owner-session", {}, { code: codes.issue() })).json().session };
    agent = { "x-snarkroute-agent-token": ops.registry.issueAgentToken({ id: "app:sample", kind: "app", label: "sample" }, 60_000) };
  }, 60_000);
  afterAll(async () => { await app.close(); ops?.close(); await ops?.tasks.drain(); for (const folder of [root, queue]) await rm(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(() => undefined); });

  it("shows what changed, keeps secrets closed and opens only the task's own folder", async () => {
    const { task } = await ops.tasks.submit(ops.registry.owner("test"), { goal: "Правка", workspace: root, dispatch: "manual" });
    const base = git("rev-parse", "HEAD").trim();
    await writeFile(join(root, "note.txt"), "стало\n"); await writeFile(join(root, ".env.local"), "KEY=1\n");
    task.attempts = [{ n: 1, executor: "x", startedAt: new Date().toISOString(), baseline: { kind: "git", head: base, entries: {}, capturedAt: "" } as never, changedFiles: ["note.txt", ".env.local"] }];
    task.result = { summary: "готово", changedFiles: ["note.txt", ".env.local"], checks: [] } as never;
    expect((await call("GET", `tasks/${task.id}/changes`, agent)).statusCode).toBe(403);
    const files = (await call("GET", `tasks/${task.id}/changes`)).json().files as Array<{ path: string; text?: string; hidden?: string }>;
    const note = files.find(file => file.path === "note.txt")!;
    expect(note.text).toContain("-было"); expect(note.text).toContain("+стало");
    expect(files.find(file => file.path === ".env.local")).not.toHaveProperty("text"); expect(JSON.stringify(files)).not.toContain("KEY=1");
    // A name written by an executor cannot lead outside the task's folder.
    task.attempts = []; task.result = { summary: "", changedFiles: ["note.txt", "../outside.txt", "C:/Windows/win.ini"], checks: [] } as never;
    const old = (await call("GET", `tasks/${task.id}/changes`)).json().files as Array<{ path: string; text?: string }>;
    expect(old.filter(file => file.text !== undefined).map(file => file.path)).not.toEqual(expect.arrayContaining(["../outside.txt"])); expect(old.filter(file => /outside|win\.ini/.test(file.path) && file.text !== undefined)).toEqual([]);
    expect((await call("POST", `tasks/${task.id}/open-folder`, agent, {})).statusCode).toBe(403); expect(opened).toEqual([]);
    expect((await call("POST", `tasks/${task.id}/open-folder`, owner, { path: "C:\\Windows" })).statusCode).toBe(200);
    expect(opened).toHaveLength(1); expect(opened[0]!.toLowerCase()).toContain("today-actions-");
    task.workdir = join(root, "missing"); expect((await call("POST", `tasks/${task.id}/open-folder`, owner, {})).statusCode).toBe(404);
  });
  it("opens an accepted document by its place in the result and nothing that runs", async () => {
    const { task } = await ops.tasks.submit(ops.registry.owner("test"), { goal: "Документы", workspace: root, dispatch: "manual" }), before = opened.length;
    await writeFile(join(root, "docs/смета, черновик.md"), "итог\n"); await writeFile(join(root, "run.cmd"), "exit"); await writeFile(join(root, "api-token.txt"), "x");
    task.result = { summary: "", changedFiles: ["docs/смета, черновик.md", "run.cmd", "api-token.txt", "../outside.txt", "C:/Windows/win.txt", "gone.md"], checks: [] } as never;
    const open = async (index: unknown, headers = owner) => (await call("POST", `tasks/${task.id}/open-file`, headers, { index })).statusCode;
    expect(await open(0)).toBe(404); // not accepted yet
    const state = task.state; task.state = "verified";
    expect(await open(0, agent)).toBe(403); expect(opened).toHaveLength(before);
    expect(await open(0)).toBe(200); expect(opened.slice(before)).toEqual([expect.stringMatching(/смета, черновик\.md$/)]);
    expect([await open(1), await open(2)]).toEqual([415, 415]);
    for (const index of [3, 4, 5, 6, -1, "0", 0.5, undefined]) expect(await open(index)).toBe(404);
    expect(opened).toHaveLength(before + 1); task.state = state;
  });
  it("lists saved versions of a listed material and refuses any other path", async () => {
    const ask = (file: string, headers = owner) => call("POST", "project-file", headers, { projectId: "lib", workspace: root, file, action: "versions" });
    const reply = (await ask("docs/brief.md")).json();
    expect(reply.versions.map((item: { title: string }) => item.title)).toEqual(["Вторая версия", "Первая версия"]);
    await writeFile(join(root, "docs/new.md"), "новый\n"); expect((await ask("docs/new.md")).json()).toMatchObject({ versions: [], note: expect.stringContaining("не ведётся") });
    expect((await ask("../secret.txt")).statusCode).toBe(404); expect((await ask(".env.local")).statusCode).toBe(404); expect((await ask("docs/brief.md", agent)).statusCode).toBe(403);
  });
  it("names the projects where an instrument really worked, for the owner only", async () => {
    const entry = (await call("GET", "catalog")).json().entries[0] as { id: string }, name = entry.id.slice(entry.id.indexOf(":") + 1);
    const { task } = await ops.tasks.submit(ops.registry.owner("test"), { goal: "Работа инструмента", workspace: root, dispatch: "manual" });
    task.spec.projectId = "lib"; task.spec.tools = [name];
    const read = async (headers = owner) => (await call("GET", "catalog/" + encodeURIComponent(entry.id), headers)).json().entry.details?.projects;
    expect(await read()).toEqual([{ id: "lib", title: "Проект", tasks: 1 }]); expect(await read(agent)).toBeUndefined();
  });
});
