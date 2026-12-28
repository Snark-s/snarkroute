import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guard } from "../../../../scripts/auto-integration-guard.mjs";
import type { ApplyRun } from "../services/workshop-apply";
import { AutoIntegration, PATIENCE_MS } from "./auto-integration";
import { IntegrationService } from "./integration";
import { autoMove, taskView } from "./task-view";
import type { AgentTask, IntegrationState } from "./types";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });
/** Real git repositories and the real merge; the restart itself, the server and the packages are controlled. */
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const put = async (root: string, path: string, text: string) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };
let dir: string, repo: string, tasks: AgentTask[], launched: string, clock: number, busy: string[], working: Array<{ id: string; title: string }>, code: { branch?: string; dirty?: boolean }, runs: ApplyRun[], starts: unknown[], refusal: string | undefined, rolledBack: Array<{ id: string; merged: string }>;
let state: unknown, integration: IntegrationService, auto: AutoIntegration;

async function add(id: string, files: Record<string, string>, over: Partial<AgentTask> = {}) {
  const path = join(dir, id), head = git(repo, "rev-parse", "HEAD");
  git(repo, "worktree", "add", "-q", "-b", id, path, "HEAD");
  for (const [name, text] of Object.entries(files)) await put(path, name, text);
  const task = { id, title: id, state: "verified", finishedAt: new Date().toISOString(), reason: "", workdir: path, worktree: { path, branch: id, repo }, chain: { rootTaskId: id, depth: 0, agents: [], fingerprints: [] },
    attempts: [{ n: 1, executor: "t", startedAt: "", baseline: { kind: "git", head, entries: {}, capturedAt: "" } }], result: { summary: "", executor: "t", changedFiles: Object.keys(files) }, spec: { checks: [] }, contract: { revision: 1, criteria: [] }, ...over } as unknown as AgentTask;
  tasks.push(task); return task;
}
const pass = async () => { const said = await auto.tick(); await integration.drain(); return said; };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "auto-move-")); repo = join(dir, "repo");
  await put(repo, "apps/server/src/base.mjs", "export const base = 1;\n"); await put(repo, "docs/a.md", "a\n");
  git(repo, "init", "-q", "-b", "main"); for (const [key, value] of [["user.name", "t"], ["user.email", "t@t"], ["core.autocrlf", "false"]]) git(repo, "config", key!, value!);
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  tasks = []; launched = git(repo, "rev-parse", "HEAD"); clock = Date.parse("2026-12-24T12:00:00Z"); busy = []; working = []; code = { branch: "main", dirty: false }; runs = []; starts = []; refusal = undefined; rolledBack = []; state = {};
  integration = new IntegrationService({ folder: join(dir, "merge"), get: id => tasks.find(task => task.id === id)!, record: async (task, next: IntegrationState) => { task.integration = next; }, launchedRevision: () => launched, rolledBack: async () => rolledBack, prepare: async () => ({ ok: true, detail: "" }) });
  auto = make();
});
function make() {
  return new AutoIntegration({ root: repo, integration, now: () => clock, busy: async () => busy, restartRefusal: async () => refusal,
    store: { readState: async (_name: string, fallback: unknown) => state ?? fallback, writeState: async (_name: string, value: unknown) => { state = structuredClone(value); } } as never,
    tasks: { list: () => tasks, workingTasks: () => working, holdAutoMove: async (id, reason) => { tasks.find(task => task.id === id)!.autoHold = { attempt: 1, reason }; },
      acceptLiveLeft: async id => { const task = tasks.find(item => item.id === id)!; task.state = "verified"; task.proof!.obstacle = undefined; return task; } },
    code: async () => { const head = git(repo, "rev-parse", "HEAD"); return { ...code, head, stale: head !== launched }; },
    apply: { latest: async () => runs.at(-1), start: async input => { starts.push(input); const run = { id: `r${runs.length}`, by: "auto", state: "restarting", startedAt: "", steps: [], before: { tasks: [] } } as ApplyRun; runs.push(run); return run; } } });
}
afterEach(async () => { autoMove.root = undefined; await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined); });

describe("D-36: checked results reach the running Workshop by themselves", () => {
  it("moves results one by one, restarts once for all of them, and confirms after the start", async () => {
    const a = await add("A", { "apps/server/src/a.mjs": "export const a = 1;\n" }), b = await add("B", { "apps/server/src/b.mjs": "export const b = 1;\n" }, { state: "paused", proof: { obstacle: { code: "needs_live", text: "Подтверждено 3 из 4. Остальное видно только вживую: вид кнопки", at: "" }, labels: [] } as never });
    await auto.init();
    expect(taskView(a)).toMatchObject({ automatic: true, needsOwner: false }); expect(taskView(b)).toMatchObject({ automatic: true, needsOwner: false });
    await pass(); expect(a.integration, a.integration?.reason).toMatchObject({ state: "applied", auto: true, running: "restart_required" }); expect(b.integration).toBeUndefined();
    await pass(); expect(b.integration, b.integration?.reason).toMatchObject({ state: "applied" }); expect(starts).toEqual([]);
    expect(taskView(a)).toMatchObject({ stage: "Ждёт перезапуска", needsOwner: false });
    expect(await pass()).toContain("Перезапускаю"); expect(starts).toEqual([{ only: ["packages", "typecheck", "drain", "interface", "server"], by: "auto" }]);
    expect(await pass()).toContain("уже применяются"); expect(starts).toHaveLength(1);
    launched = git(repo, "rev-parse", "HEAD"); runs[0]!.state = "done"; await integration.reconcile(tasks);
    expect([a, b].map(task => task.integration!.running)).toEqual(["confirmed", "confirmed"]); expect(taskView(a).status).toBe("done"); expect(await pass()).toBe("переносить нечего");
  });

  it("waits while anything works, and after half an hour lets only the running steps finish", async () => {
    await add("A", { "apps/server/src/a.mjs": "1;\n" }); await pass();
    for (const [set, clear, why] of [[() => { code.dirty = true; }, () => { code.dirty = false; }, "незаконченные правки"], [() => { code.branch = "x"; }, () => { code.branch = "main"; }, "ветка x"], [() => { refusal = "суточный предел"; }, () => { refusal = undefined; }, "суточный предел"], [() => { busy = ["comfyui"]; }, () => { busy = []; }, "comfyui"]] as const) {
      set(); clock += PATIENCE_MS + 1; expect(await pass()).toContain(why); clear();
    }
    clock = Date.parse("2026-12-24T12:00:00Z"); state = {}; auto = make(); working = [{ id: "x", title: "Долгая" }];
    expect(await pass()).toContain("Долгая"); expect(starts).toEqual([]);
    clock += PATIENCE_MS + 1; await pass(); expect(starts).toHaveLength(1);
  });

  it("leaves to the owner the rules, dependencies, a switched-off mover and another repository", async () => {
    const rules = await add("rules", { "docs/decisions/REGISTRY.md": "x\n" }), deps = await add("deps", { "apps/server/package.json": "{}\n" }), other = await add("other", { "docs/b.md": "b\n" }, { worktree: { path: join(dir, "other"), branch: "other", repo: join(dir, "elsewhere") } as never });
    const before = git(repo, "rev-parse", "HEAD"); await pass(); await pass();
    expect(git(repo, "rev-parse", "HEAD")).toBe(before);
    for (const task of [rules, deps]) expect(taskView(task)).toMatchObject({ needsOwner: true, action: { kind: "integrate" }, reason: expect.stringContaining("только по твоей кнопке") });
    expect(other.integration).toBeUndefined(); expect(taskView(other).action.kind).toBe("integrate");
    const plain = await add("plain", { "docs/c.md": "c\n" });
    await auto.set(false); expect(await pass()).toBe("выключено"); expect(plain.integration).toBeUndefined(); expect(taskView(plain).needsOwner).toBe(true);
    expect((await make().view()).enabled).toBe(false);
  });

  it("does not repeat a conflict and asks for no restart when the result already runs", async () => {
    const a = await add("A", { "docs/a.md": "mine\n" }); await put(repo, "docs/a.md", "theirs\n"); git(repo, "commit", "-qam", "theirs"); launched = git(repo, "rev-parse", "HEAD");
    await pass(); expect(a.integration?.state).toBe("conflict"); expect(await pass()).toBe("переносить нечего"); expect(taskView(a).action.kind).toBe("dispatch");
    const done = await add("done", { "apps/server/src/d.mjs": "1;\n" }); git(done.worktree!.path, "add", "."); git(done.worktree!.path, "commit", "-qm", "d"); git(repo, "merge", "-q", "--ff-only", "done"); launched = git(repo, "rev-parse", "HEAD");
    await pass(); expect(done.integration).toMatchObject({ state: "applied", running: "confirmed" }); expect(starts).toEqual([]);
  });

  it("does not transfer the executor report answer.md or let it conflict with main", async () => {
    const task = await add("answer-only", { "answer.md": "НУЖЕН ВЛАДЕЛЕЦ: owner_decision: выбрать А или Б\n" });
    await put(repo, "answer.md", "отчёт основной ветки\n"); git(repo, "add", "answer.md"); git(repo, "commit", "-qm", "основной отчёт");
    await integration.start(task.id, { kind: "owner", id: "owner" } as never); await integration.drain();
    expect(task.integration, task.integration?.reason).toMatchObject({ state: "applied", files: [] });
    expect(await readFile(join(repo, "answer.md"), "utf8")).toBe("отчёт основной ветки\n");
  });

  it("keeps the report of main when the agent has committed its own (YuE2-Studio, 27.12.2026)", async () => {
    const task = await add("committed", { "answer.md": "отчёт задачи\n", "docs/new.md": "смета\n" });
    git(task.worktree!.path, "add", "."); git(task.worktree!.path, "commit", "-qm", "этап 1");
    await put(repo, "answer.md", "отчёт основной ветки\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "чужой отчёт");
    await integration.start(task.id, { kind: "owner", id: "owner" } as never); await integration.drain();
    expect(task.integration, task.integration?.reason).toMatchObject({ state: "applied", files: ["docs/new.md"], running: "confirmed" });
    expect(await readFile(join(repo, "answer.md"), "utf8")).toBe("отчёт основной ветки\n");
    expect(await readFile(join(repo, "docs/new.md"), "utf8")).toBe("смета\n");
    expect(git(repo, "log", "-1", "--format=%P").split(" ")).toHaveLength(2);

    // Without a conflict git would have carried the report over silently.
    git(repo, "rm", "-q", "answer.md"); git(repo, "commit", "-qm", "отчёт убран");
    const next = await add("silent", { "answer.md": "ещё отчёт\n", "docs/next.md": "этап 2\n" });
    git(next.worktree!.path, "add", "."); git(next.worktree!.path, "commit", "-qm", "этап 2");
    await integration.start(next.id, { kind: "owner", id: "owner" } as never); await integration.drain();
    expect(next.integration, next.integration?.reason).toMatchObject({ state: "applied", files: ["docs/next.md"] });
    expect(git(repo, "ls-files", "answer.md")).toBe(""); expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("still stops on a real conflict that comes together with the report", async () => {
    const task = await add("both", { "answer.md": "отчёт задачи\n", "docs/a.md": "версия задачи\n" });
    git(task.worktree!.path, "add", "."); git(task.worktree!.path, "commit", "-qm", "этап");
    await put(repo, "answer.md", "отчёт\n"); await put(repo, "docs/a.md", "версия основной ветки\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "main");
    const head = git(repo, "rev-parse", "HEAD");
    await integration.start(task.id, { kind: "owner", id: "owner" } as never); await integration.drain();
    expect(task.integration).toMatchObject({ state: "conflict" }); expect(task.integration!.reason).toContain("docs/a.md"); expect(task.integration!.reason).not.toContain("answer.md");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });

  it("closes the card by the clock when the stopped branch is merged by hand on a running server", async () => {
    const task = await add("by-hand", { "answer.md": "отчёт\n", "docs/report.md": "смета\n" });
    git(task.worktree!.path, "add", "."); git(task.worktree!.path, "commit", "-qm", "этап 1");
    task.integration = { state: "conflict", at: "2026-12-27T10:07:00.000Z", files: ["answer.md", "docs/report.md"], reason: "answer.md" };
    await auto.set(false); await auto.tick();
    expect(task.integration.state).toBe("conflict"); expect(taskView(task)).toMatchObject({ needsOwner: true });
    git(repo, "merge", "-q", "--no-ff", "-m", "вручную", "by-hand");
    await auto.tick();
    // Only documents: the server that started before the merge has nothing to load.
    expect(task.integration).toMatchObject({ state: "applied", running: "confirmed", files: ["docs/report.md"] });
    expect(taskView(task)).toMatchObject({ status: "done", needsOwner: false });
  });

  it("keeps a conflict in a real result file stopped while answer.md alone is ignored", async () => {
    const task = await add("mixed", { "answer.md": "отчёт задачи\n", "docs/result.md": "версия задачи\n" });
    await put(repo, "docs/result.md", "версия основной ветки\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "основной результат");
    await integration.start(task.id, { kind: "owner", id: "owner" } as never); await integration.drain();
    expect(task.integration?.state).toBe("conflict");
    expect(task.integration?.files).toContain("docs/result.md");
    expect(task.integration?.files).not.toContain("answer.md");
  });

  it("reconciles a stopped transfer already merged into main, but protects dirty results and rolled back work", async () => {
    const merged = await add("already-merged", { "apps/server/src/already.mjs": "export const yes = 1;\n" });
    git(merged.worktree!.path, "add", "."); git(merged.worktree!.path, "commit", "-qm", "accepted result");
    git(repo, "merge", "-q", "--ff-only", "already-merged"); launched = git(repo, "rev-parse", "HEAD");
    merged.integration = { state: "conflict", at: "2026-12-27T10:00:00.000Z", files: ["apps/server/src/already.mjs"], reason: "old conflict" };
    await integration.reconcile(tasks);
    expect(merged.integration).toMatchObject({ state: "applied", running: "confirmed" });

    const dirty = await add("dirty-result", { "apps/server/src/dirty.mjs": "export const dirty = 1;\n" });
    git(dirty.worktree!.path, "add", "."); git(dirty.worktree!.path, "commit", "-qm", "dirty result");
    git(repo, "merge", "-q", "--ff-only", "dirty-result");
    await put(dirty.worktree!.path, "apps/server/src/uncommitted.mjs", "export const no = 1;\n");
    dirty.integration = { state: "failed", at: "2026-12-27T10:01:00.000Z", files: ["apps/server/src/dirty.mjs"], reason: "old failure" };
    await integration.reconcile(tasks); expect(dirty.integration.state).toBe("failed");

    const rolled = await add("rolled-back", { "apps/server/src/rolled.mjs": "export const rolled = 1;\n" });
    git(rolled.worktree!.path, "add", "."); git(rolled.worktree!.path, "commit", "-qm", "rolled result");
    git(repo, "merge", "-q", "--ff-only", "rolled-back");
    rolled.integration = { state: "blocked", at: "2026-12-27T10:02:00.000Z", files: ["apps/server/src/rolled.mjs"], rolledBack: git(repo, "rev-parse", "HEAD"), reason: "rolled back" };
    await integration.reconcile(tasks); expect(rolled.integration.state).toBe("blocked");
  });

  it("closes a merged result whose list still names a file the task has already removed", async () => {
    await put(repo, "scripts/scaffold.cjs", "console.log('одноразовые леса');\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "scaffold");
    const done = await add("gone", { "apps/server/src/g.mjs": "1;\n" });
    git(done.worktree!.path, "rm", "-q", "scripts/scaffold.cjs"); git(done.worktree!.path, "add", "."); git(done.worktree!.path, "commit", "-qm", "g");
    git(repo, "merge", "-q", "--ff-only", "gone"); launched = git(repo, "rev-parse", "HEAD");
    await integration.start("gone", { kind: "owner", id: "owner" } as never); await integration.drain();
    expect(done.integration, done.integration?.reason).toMatchObject({ state: "applied", running: "confirmed" });
    expect(done.integration!.files).toContain("scripts/scaffold.cjs");
  });

  it("carries removals the task has not committed, staged or not", async () => {
    await put(repo, "scripts/one.cjs", "one\n"); await put(repo, "scripts/two.cjs", "two\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "old");
    const task = await add("removes", { "docs/r.md": "r\n" });
    git(task.worktree!.path, "rm", "-q", "scripts/one.cjs"); await rm(join(task.worktree!.path, "scripts/two.cjs"));
    await integration.start("removes", { kind: "owner", id: "owner" } as never); await integration.drain();
    expect(task.integration, task.integration?.reason).toMatchObject({ state: "applied" });
    expect(git(repo, "ls-files", "scripts", "docs/r.md")).toBe("docs/r.md");
  });

  it("merges the passport entry by entry, keeps both new ones and leaves a real contradiction to the owner", async () => {
    const passport = (version: string, line: string) => `# Паспорт\nВерсия паспорта: ${version}\n${line}\n`, json = (version: string) => `{\n  "passportVersion": "${version}"\n}\n`;
    const write = async (root: string, version: string, line: string) => { await put(root, "docs/WORKSHOP-PASSPORT.md", passport(version, line)); await put(root, "docs/workshop-passport.json", json(version)); };
    await write(repo, "2026-12-24.1", "А · Б · В"); git(repo, "add", "."); git(repo, "commit", "-qm", "p");
    const a = await add("A", { "docs/A.md": "x\n" }), b = await add("B", { "docs/B.md": "x\n" }), c = await add("C", { "docs/C.md": "x\n" });
    await write(a.worktree!.path, "2026-12-24.2", "А · новое-А · Б · В"); await write(b.worktree!.path, "2026-12-24.2", "А · новое-Б · Б · В исправлено"); await write(c.worktree!.path, "2026-12-24.2", "А · Б · В иначе");
    for (let n = 0; n < 3; n += 1) await pass();
    expect([a, b, c].map(task => task.integration?.state), b.integration?.reason).toEqual(["applied", "applied", "conflict"]);
    expect((await readFile(join(repo, "docs/WORKSHOP-PASSPORT.md"), "utf8"))).toBe(passport("2026-12-24.3", "А · новое-А · новое-Б · Б · В исправлено"));
    expect(await readFile(join(repo, "docs/workshop-passport.json"), "utf8")).toBe(json("2026-12-24.3")); expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("shows a failed restart once on the card and does not restart the same code again", async () => {
    const a = await add("A", { "apps/server/src/a.mjs": "1;\n" }); await pass(); await pass();
    runs[0]!.state = "failed"; runs[0]!.reason = "Проверка типов не прошла";
    await pass(); await pass(); expect(starts).toHaveLength(1); expect(taskView(a)).toMatchObject({ needsOwner: true, action: { kind: "restart" }, reason: expect.stringContaining("Проверка типов не прошла") });
  });

  it("returns the previous code when the new server never answers, and lets the corrected result in later", async () => {
    const before = launched, a = await add("A", { "apps/server/src/a.mjs": "сломано\n", "docs/new.md": "остаётся\n" }); await pass();
    const merged = a.integration!.merged!, build = vi.fn(async () => undefined), start = vi.fn(async () => undefined);
    const result = await guard(repo, { before, startedAt: "old", tasks: [{ id: "A", merged }] }, { wait: async () => undefined, health: async () => undefined, build, start });
    expect(result.outcome).toBe("rolled_back"); expect(build).toHaveBeenCalledOnce(); expect(start).toHaveBeenCalledOnce();
    await expect(readFile(join(repo, "apps/server/src/a.mjs"))).rejects.toThrow(); expect(await readFile(join(repo, "docs/new.md"), "utf8")).toBe("остаётся\n");
    rolledBack = (JSON.parse(await readFile(join(repo, "data/sentinel/auto-rollback.json"), "utf8")) as { tasks: typeof rolledBack }).tasks; launched = git(repo, "rev-parse", "HEAD");
    await integration.reconcile(tasks);
    expect(a.integration).toMatchObject({ state: "failed", rolledBack: merged }); expect(taskView(a)).toMatchObject({ status: "failed", action: { kind: "dispatch" } });
    await pass(); expect(a.integration?.state).toBe("failed");
    // The executor fixes it in the same copy; the owner's button must bring the whole result, not only the last edit.
    await put(a.worktree!.path, "apps/server/src/fix.mjs", "export const fix = 1;\n"); await put(a.worktree!.path, "apps/server/src/a.mjs", "export const a = 2;\n");
    await integration.start("A", { kind: "owner", id: "owner" } as never); await integration.drain();
    expect(a.integration, a.integration?.reason).toMatchObject({ state: "applied" }); expect(await readFile(join(repo, "apps/server/src/a.mjs"), "utf8")).toContain("a = 2"); expect(await readFile(join(repo, "apps/server/src/fix.mjs"), "utf8")).toContain("fix");
  });

  it("never rolls back a server that answers: the new one, or the old one that was not replaced", async () => {
    const commit = vi.fn(), wait = async () => undefined, input = { before: launched, startedAt: "old", tasks: [] }; let polls = 0;
    expect((await guard(repo, input, { wait, commit, health: async () => ++polls > 20 ? { startedAt: "new" } : undefined })).outcome).toBe("started");
    expect((await guard(repo, input, { wait, commit, health: async () => ({ startedAt: "old" }) })).outcome).toBe("not_restarted");
    expect(commit).not.toHaveBeenCalled();
  });
});
