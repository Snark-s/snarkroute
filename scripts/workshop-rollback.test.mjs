import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { rollback, rollbackPlan } from "./workshop-rollback.mjs";

async function workshop(use) {
  const root = await mkdtemp(join(tmpdir(), "workshop-rollback-test-")), saved = process.env.AGENT_OPS_DATA_DIR;
  delete process.env.AGENT_OPS_DATA_DIR;
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const put = async (path, text) => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); };
  const read = path => readFile(join(root, path), "utf8");
  const commit = message => { git("add", "-A"); git("commit", "-qm", message); return git("rev-parse", "HEAD"); };
  const proven = (...revisions) => put("data/sentinel/known-good.json", JSON.stringify({ versions: revisions.map(revision => ({ revision, verifiedAt: "2026-12-22T10:00:00Z" })) }));
  try {
    git("init", "-q", "-b", "main"); git("config", "user.name", "t"); git("config", "user.email", "t@t"); git("config", "core.autocrlf", "false");
    await put(".gitignore", "data/sentinel/\napps/server/data/agent-ops/\n");
    await put("apps/server/src/a.ts", "good"); await put("docs/decisions.md", "one"); await put("apps/server/data/h3.json", "1");
    const good = commit("good");
    await put("apps/server/src/a.ts", "broken"); await put("apps/server/src/new.ts", "new"); await put("docs/decisions.md", "two"); await put("apps/server/data/h3.json", "2");
    const bad = commit("bad");
    await use({ root, git, put, read, commit, proven, good, bad });
  } finally { if (saved !== undefined) process.env.AGENT_OPS_DATA_DIR = saved; await rm(root, { recursive: true, force: true }); }
}

test("returns proven code as a new commit and keeps decisions, data and the owner's own files", () => workshop(async w => {
  await w.proven(w.good); await w.put("owner-notes.txt", "mine");
  const plan = await rollbackPlan(w.root);
  assert.deepEqual([plan.problems, plan.files.sort(), w.git("rev-parse", "HEAD")], [[], ["apps/server/src/a.ts", "apps/server/src/new.ts"], w.bad]);
  let built = 0;
  const result = await rollback(w.root, { build: async () => { built += 1; } });
  assert.equal(result.ok, true); assert.equal(built, 1);
  assert.deepEqual([await w.read("apps/server/src/a.ts"), await w.read("docs/decisions.md"), await w.read("apps/server/data/h3.json"), await w.read("owner-notes.txt")], ["good", "two", "2", "mine"]);
  await assert.rejects(w.read("apps/server/src/new.ts"));
  assert.equal(w.git("rev-parse", "HEAD~1"), w.bad);
  assert.equal(w.git("status", "--porcelain"), "?? owner-notes.txt");
  assert.match(await w.read("data/sentinel/rollback.jsonl"), /"event":"applied"/);
  assert.match((await rollbackPlan(w.root)).problems[0], /Нет другой/);
}));

test("puts the code back when the proven version does not build", () => workshop(async w => {
  await w.proven(w.good); let run = 0;
  const result = await rollback(w.root, { build: async () => { if (++run === 1) throw new Error("tsc"); } });
  assert.equal(result.ok, false); assert.match(result.problems[0], /Код возвращён как был/);
  assert.equal(w.git("diff", w.bad, "HEAD"), ""); assert.equal(await w.read("apps/server/src/a.ts"), "broken"); assert.equal(run, 2);
  assert.match(await w.read("data/sentinel/rollback.jsonl"), /"event":"failed"/);
}));

test("changes nothing while work is running, over uncommitted edits, off main, or to an unproven version", () => workshop(async w => {
  await w.proven(w.bad, w.good);
  const refused = async (pattern, options) => { const r = await rollback(w.root, { ...options, build: () => assert.fail("built") }); assert.equal(r.ok, false); assert.match(r.problems.join(" "), pattern); assert.equal(w.git("rev-parse", "HEAD"), w.bad); };
  await refused(/нет среди проверенных/, { to: "deadbeef" });
  await w.put("apps/server/data/agent-ops/tasks/t-1/task.json", JSON.stringify({ state: "running" })); await refused(/выполняются задачи: t-1/);
  await w.put("apps/server/data/agent-ops/tasks/t-1/task.json", "{"); await refused(/Очередь задач не прочитана/);
  await w.put("apps/server/data/agent-ops/tasks/t-1/task.json", JSON.stringify({ state: "completed" }));
  await w.put("apps/server/src/a.ts", "owner edit"); await refused(/Незакоммиченные правки/); assert.equal(await w.read("apps/server/src/a.ts"), "owner edit");
  w.git("checkout", "-q", "--", "."); w.git("checkout", "-q", "-b", "other"); await refused(/а не main/);
}));
