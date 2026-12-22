#!/usr/bin/env node
/**
 * Returns the Workshop code to a version that was proven to work (data/sentinel/known-good.json, written by the Sentinel).
 *   node scripts/workshop-rollback.mjs            shows the plan and changes nothing
 *   node scripts/workshop-rollback.mjs --apply    does it
 *   --to <revision>                               another proven version
 * History is never rewritten: the old code comes back as one new commit on main. Documents, decisions, reports and data
 * stay as they are now. The running server is not touched: it is restarted by the launcher button (or workshop_restart),
 * and a server that no longer starts is brought up by the launcher watchdog.
 */
import { execFile, spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Never rolled back: the owner's decisions and everything the Workshop produced since. */
export const KEPT = ["docs", "reports", "data", "apps/server/data"];
const kept = path => KEPT.some(folder => path === folder || path.startsWith(folder + "/"));

function git(root, args, { env, input } = {}) {
  return new Promise((done, fail) => {
    const child = execFile("git", ["-c", "core.quotepath=false", ...args], { cwd: root, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } },
      (error, stdout, stderr) => error ? fail(new Error(String(stderr).trim() || error.message)) : done(String(stdout)));
    if (input !== undefined) child.stdin.end(input);
  });
}

export async function knownGood(root) {
  const text = await readFile(join(root, "data", "sentinel", "known-good.json"), "utf8").catch(() => "");
  try { return JSON.parse(text).versions.filter(item => /^[a-f0-9]{40}$/.test(item.revision)); } catch { return []; }
}

async function activeTasks(root) {
  const folder = process.env.AGENT_OPS_DATA_DIR?.trim() || join(root, "apps", "server", "data", "agent-ops"), found = [];
  const entries = await readdir(join(folder, "tasks"), { withFileTypes: true }).catch(error => { if (error.code === "ENOENT") return []; throw error; });
  for (const entry of entries.filter(item => item.isDirectory())) {
    const text = await readFile(join(folder, "tasks", entry.name, "task.json"), "utf8").catch(error => { if (error.code === "ENOENT") return undefined; throw error; });
    if (text !== undefined && ["running", "awaiting_verification"].includes(JSON.parse(text).state)) found.push(entry.name);
  }
  return found;
}

const changed = async (root, from, to) => (await git(root, ["diff", "--name-only", "-z", "--no-renames", from, to])).split("\0").filter(path => path && !kept(path));

export async function rollbackPlan(root, to) {
  const problems = [], head = (await git(root, ["rev-parse", "HEAD"])).trim(), branch = (await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  const versions = await knownGood(root);
  let target;
  if (to) target = versions.find(item => item.revision.startsWith(to));
  // The newest proven version whose code differs from what is on disk now.
  else for (const item of versions) if ((await changed(root, item.revision, head).catch(() => [])).length) { target = item; break; }
  if (branch !== "main") problems.push(`Открыта ветка ${branch}, а не main.`);
  if (!target) return { head, target: undefined, files: [], problems: [...problems, to ? `Версии ${to} нет среди проверенных.` : "Нет другой проверенной версии, к которой можно вернуться."] };
  if (!await git(root, ["merge-base", "--is-ancestor", target.revision, head]).then(() => true, () => false)) problems.push("Проверенная версия не входит в историю main.");
  const files = await changed(root, target.revision, head);
  const dirty = (await git(root, ["status", "--porcelain", "-z", "--no-renames"])).split("\0").filter(Boolean).map(line => line.slice(3));
  const overlap = files.filter(path => dirty.some(item => item === path || item.endsWith("/") && path.startsWith(item)));
  if (overlap.length) problems.push(`Незакоммиченные правки в тех же файлах: ${overlap.slice(0, 5).join(", ")}.`);
  try { const tasks = await activeTasks(root); if (tasks.length) problems.push(`Сейчас выполняются задачи: ${tasks.join(", ")}.`); }
  catch { problems.push("Очередь задач не прочитана, поэтому откат не начат."); }
  return { head, target, files, problems };
}

/** One new commit on top of main with the code of `revision` and today's documents and data. Fast-forward only. */
export async function commitCodeOf(root, revision, message) {
  const temp = await mkdtemp(join(tmpdir(), "workshop-rollback-")), env = { GIT_INDEX_FILE: join(temp, "index") };
  try {
    const head = (await git(root, ["rev-parse", "HEAD"])).trim();
    await git(root, ["read-tree", revision], { env });
    await git(root, ["rm", "-r", "-f", "-q", "--cached", "--ignore-unmatch", "--", ...KEPT], { env });
    const today = await git(root, ["ls-tree", "-r", "-z", head, "--", ...KEPT]);
    if (today) await git(root, ["update-index", "-z", "--index-info"], { env, input: today });
    const tree = (await git(root, ["write-tree"], { env })).trim();
    const commit = (await git(root, ["commit-tree", tree, "-p", head, "-m", message])).trim();
    await git(root, ["merge", "--ff-only", "-q", commit]);
    return commit;
  } finally { await rm(temp, { recursive: true, force: true }); }
}

function step(root, command, args) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd: root, stdio: "inherit", windowsHide: true, shell: process.platform === "win32" && command !== process.execPath, env: { ...process.env, NODE_ENV: "" } });
    child.once("error", fail);
    child.once("exit", code => code === 0 ? done() : fail(new Error(`${args.join(" ")}: код ${code}`)));
  });
}
async function rebuild(root) {
  await step(root, "corepack", ["pnpm", "install", "--offline", "--frozen-lockfile"]);
  await step(root, "corepack", ["pnpm", "--filter", "\"@snarkroute/server^...\"", "run", "build"]);
  await step(root, process.execPath, ["scripts/start-launcher.mjs", "--frontend-only"]);
}

export async function rollback(root, { to, build = rebuild, now = () => new Date() } = {}) {
  const plan = await rollbackPlan(root, to);
  if (plan.problems.length) return { ok: false, ...plan };
  const log = async entry => { await mkdir(join(root, "data", "sentinel"), { recursive: true }); await appendFile(join(root, "data", "sentinel", "rollback.jsonl"), JSON.stringify({ at: now().toISOString(), from: plan.head, to: plan.target.revision, ...entry }) + "\n"); };
  await log({ event: "started", files: plan.files.length });
  const commit = await commitCodeOf(root, plan.target.revision, `revert: return the Workshop code to the proven version ${plan.target.revision.slice(0, 8)}`);
  try { await build(root); }
  catch (error) {
    // The old code does not build here: bring back what was on disk instead of leaving a half-finished version.
    const returned = await commitCodeOf(root, plan.head, `revert: rollback to ${plan.target.revision.slice(0, 8)} did not build, keep ${plan.head.slice(0, 8)}`);
    const rebuilt = await build(root).then(() => true, () => false);
    await log({ event: "failed", error: error.message, returned, rebuilt });
    return { ok: false, ...plan, problems: [`Сборка проверенной версии не прошла: ${error.message}. Код возвращён как был${rebuilt ? "" : ", но пересобрать его не удалось"}.`] };
  }
  await log({ event: "applied", commit });
  return { ok: true, ...plan, commit };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = process.cwd(), args = process.argv.slice(2), at = args.indexOf("--to"), to = at >= 0 ? args[at + 1] : undefined;
  const result = args.includes("--apply") ? await rollback(root, { to }) : await rollbackPlan(root, to);
  if (result.target) console.log(`Сейчас: ${result.head.slice(0, 8)}\nПроверенная версия: ${result.target.revision.slice(0, 8)} от ${new Date(result.target.verifiedAt).toLocaleString("ru-RU")}\nФайлов вернётся: ${result.files.length}. Документы, решения и данные не меняются.`);
  for (const problem of result.problems) console.log("Нельзя: " + problem);
  if (result.problems.length) process.exitCode = 1;
  else if (result.commit) console.log(`Готово, коммит ${result.commit.slice(0, 8)}. Нажмите в Мастерской «Перезапустить SnarkRoute». Если сервер не запущен, лаунчер поднимет его сам.`);
  else console.log("Это только план. Выполнить: node scripts/workshop-rollback.mjs --apply");
}
