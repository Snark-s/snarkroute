import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { LIVE_PROBE_LABELS, liveProbesFor, namedPlaces } from "./live-probes";
import { inferTaskKind } from "./router";
import { git, gitTopLevel, killProcessTree } from "./workspace";
import type { AgentTask, TaskCheck, TaskSpec } from "./types";

/**
 * The Acceptor's own verification plan. A task often arrives with text criteria and no checks; the result then could
 * never be proven and the owner was asked to pick files (four tasks of 20 December 2026). The plan is built from what
 * actually changed. It never calls a model, never runs the executor again and never reaches the network by itself.
 */
export type ProofObstacleCode = "not_configured" | "not_run" | "missing_dependencies" | "executor_unavailable" | "no_resources" | "defect" | "insufficient_evidence" | "unknown_outcome" | "no_result" | "needs_live";
export const PROOF_OBSTACLE_LABELS: Record<ProofObstacleCode, string> = {
  not_configured: "Проверка ещё не настроена", not_run: "Проверка не запускалась", missing_dependencies: "Для проверки не хватает зависимостей",
  executor_unavailable: "Проверяющая модель недоступна", no_resources: "Не хватает ресурсов компьютера", defect: "Проверка нашла ошибку",
  insufficient_evidence: "Доказательств недостаточно", unknown_outcome: "Исход прошлого запуска неизвестен", no_result: "Исполнитель не оставил изменений", needs_live: "Осталась живая проверка"
};

export const PART_CHARS = 11_000;
const MAX_CHANGE_PARTS = 18;
const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST = /\.(test|spec)\.[cm]?[jt]sx?$/;
const TEXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|json|jsonl|md|txt|css|html|ya?ml|toml|ps1|sql|csv|svg)$/i;
const IGNORED = /(^|\/)(node_modules|dist|graphify-out|\.git|__pycache__)(\/|$)|(^|\/)reports\/review-[^/]*$|(^|\/)pnpm-lock\.yaml$/;
/** Never copy possible secrets into evidence that a reviewing model reads. */
const PRIVATE = /(^|\/)\.env|secret|credential|\.pem$|\.key$|id_rsa|token\.json$/i;

const slash = (path: string) => path.replaceAll("\\", "/");
const exists = (path: string) => access(path).then(() => true, () => false);

/**
 * Where the task's own work begins. The baseline of the first attempt goes stale as soon as the main branch moves on
 * and the task's branch takes that in: the difference against it then shows other agents' commits, crowds the actual
 * change out of the evidence and the Acceptor sees hundreds of files instead of a few (task of 20 December 2026 saw
 * 338). The branch point of the task's own commits is taken instead — the newest commit of the branch that some other
 * ref already holds — and only when the recorded baseline is its ancestor, so the result itself is never cut away.
 * Commits made on this very branch stay the task's own even after somebody has already merged them (its reflog knows).
 */
async function branchPoint(workdir: string, branch: string, recorded: string): Promise<{ base: string; own: Set<string> }> {
  const refs = await git(workdir, ["for-each-ref", "--format=%(objectname) %(refname)"]).catch(() => "");
  const others = [...new Set(refs.split("\n").map(line => line.trim().split(" ")).filter(([, name]) => name && name !== `refs/heads/${branch}`).map(([commit]) => commit!))];
  const own = new Set((await git(workdir, ["rev-list", "HEAD", "--not", ...others]).catch(() => "")).trim().split("\n").filter(Boolean));
  for (const row of (await git(workdir, ["reflog", "show", branch, "--format=%H %gs"]).catch(() => "")).split("\n")) { const made = /^(\w{40}) commit(?: \((?:amend|initial)\))?:/.exec(row); if (made) own.add(made[1]!); }
  const line = (await git(workdir, ["rev-list", "--topo-order", `--max-count=${own.size + 2}`, "HEAD"]).catch(() => "")).trim().split("\n").filter(Boolean);
  const point = line.find(commit => !own.has(commit));
  if (!point || point === recorded) return { base: recorded, own };
  const narrows = await git(workdir, ["merge-base", "--is-ancestor", recorded, point]).then(() => true, () => false);
  return { base: narrows ? point : recorded, own };
}

/** The exact state of the task's own worktree: commit, uncommitted edits and new files. Undefined when it cannot be named. */
export async function resultMark(task: Pick<AgentTask, "workdir" | "worktree">): Promise<string | undefined> {
  if (!task.workdir || !task.worktree) return undefined;
  try {
    const parts = [await git(task.workdir, ["rev-parse", "HEAD"]), await git(task.workdir, ["diff", "--binary", "HEAD"])];
    // The Acceptor and the executor leave their own reports next to the work; they are not the result.
    const fresh = (await git(task.workdir, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(path => path && !IGNORED.test(path)).sort();
    for (const path of fresh) parts.push(path, createHash("sha256").update(await readFile(join(task.workdir, path))).digest("hex"));
    return createHash("sha256").update(parts.join("\n")).digest("hex");
  } catch { return undefined; }
}

/** The executor's report in the root of its worktree. The Acceptor and the Secretary read it; it never travels to main. */
export const REPORT_FILE = "answer.md";
/** Whether a changed path belongs to the result, and not to reports, dependencies or build output. */
export const isResultFile = (path: string) => slash(path) !== REPORT_FILE && !IGNORED.test(slash(path));

/** Files of the result: everything different from the task's base in its own worktree, or what the attempts recorded in a shared folder. */
export async function resultFiles(task: AgentTask): Promise<{ files: string[]; report?: string; base?: string; git: boolean }> {
  const recorded = task.attempts.flatMap(attempt => attempt.changedFiles ?? []).filter(path => !path.startsWith("("));
  if (!task.workdir) return { files: [], git: false };
  const repo = Boolean(await gitTopLevel(task.workdir));
  const recordedBase = task.attempts.find(attempt => attempt.baseline?.head)?.baseline?.head;
  const start = repo && task.worktree && recordedBase ? await branchPoint(task.workdir, task.worktree.branch, recordedBase) : undefined, base = start?.base ?? recordedBase;
  let files = recorded;
  if (repo && task.worktree && base) {
    const tracked = await git(task.workdir, ["diff", "--name-only", "-z", base]);
    const untracked = await git(task.workdir, ["ls-files", "--others", "--exclude-standard", "-z"]);
    files = (tracked + untracked).split("\0").filter(Boolean);
    const taken = await takenFromMain(task.workdir, task.worktree.repo, base, files, start?.own);
    if (taken.size < files.length) files = files.filter(path => !taken.has(path));
  }
  const all = [...new Set(files.map(slash))].sort();
  // Only a worktree is ever merged; in a shared folder answer.md may be the very thing that was ordered.
  if (!task.worktree) return { files: all.filter(path => !IGNORED.test(path)), base, git: repo };
  return { files: all.filter(isResultFile), ...(all.includes(REPORT_FILE) ? { report: REPORT_FILE } : {}), base, git: repo };
}

/** Files that stand exactly as the main branch had them after the base: brought over by a copy instead of a merge, not made by the task. */
async function takenFromMain(workdir: string, repo: string, base: string, files: string[], own = new Set<string>()): Promise<Set<string>> {
  try {
    const main = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const seen = new Set<string>(); let mine = false;
    for (const row of (await git(repo, ["-c", "core.quotepath=false", "log", "-m", "--raw", "--no-abbrev", "--no-renames", "--format=commit %H", `${base}..${main}`])).split("\n")) {
      const commit = /^commit (\w{40})/.exec(row); if (commit) { mine = own.has(commit[1]!); continue; }
      const match = mine ? null : /^:\d+ \d+ \w+ (\w+) \w\t(.+)$/.exec(row); if (match) seen.add(`${match[1]} ${match[2]}`);
    }
    if (!seen.size) return new Set();
    const edited = new Set((await git(workdir, ["diff", "--name-only", "-z", "HEAD"])).split("\0").filter(Boolean));
    const now = new Map((await git(workdir, ["ls-tree", "-r", "-z", "HEAD"])).split("\0").filter(Boolean).map(row => { const [meta, path] = row.split("\t"); return [path!, meta!.split(" ")[2]!] as const; }));
    return new Set(files.filter(path => !edited.has(path) && seen.has(`${now.get(path) ?? "0".repeat(40)} ${path}`)));
  } catch { return new Set(); }
}

/** The change of one file as text: a patch against the base, or the whole file when it is new. */
export async function changeText(workdir: string, path: string, base?: string): Promise<string> {
  const known = base ? await git(workdir, ["cat-file", "-e", `${base}:${path}`]).then(() => true, () => false) : false;
  if (known) return git(workdir, ["diff", "--no-ext-diff", "--no-color", base!, "--", path]);
  return `new file ${path}\n${await readFile(join(workdir, path), "utf8")}`;
}

async function packageOf(workdir: string, path: string): Promise<string | undefined> {
  for (let folder = slash(dirname(path)); folder !== "."; folder = slash(dirname(folder))) if (await exists(join(workdir, folder, "package.json"))) return folder;
  return undefined;
}

export type ProofPlan = { checks: TaskCheck[]; labels: string[]; omitted: string[]; packages: string[] };

/** What the owner sees before launch, when no file has changed yet. */
export function expectedProof(spec: TaskSpec): string[] {
  if (spec.checks?.length) return [];
  const states = servicesNamed(spec).map(name => name === "queue" ? "фактическое состояние очереди" : "фактическое состояние Технорадара");
  return (spec.requirements?.kind ?? "code_edit") === "code_edit"
    ? ["фактические изменения файлов", "проверка типов затронутых пакетов", "тесты затронутых файлов", ...states, "независимая оценка по критериям"]
    : ["сохранённый результат", "изменённые файлы, если они есть", ...states, "независимая оценка по критериям"];
}

function servicesNamed(spec: TaskSpec): Array<"queue" | "tech_radar"> {
  const text = [spec.title, ...(spec.acceptance ?? []), ...(spec.criteria ?? []).map(item => item.description)].join(" ").toLowerCase();
  return [...(/технорадар|tech.?radar/.test(text) ? ["tech_radar" as const] : []), ...(/(создан|скорректирован|порядок|приоритет)[^.]{0,60}очеред|очеред[^.]{0,60}(создан|скорректирован|порядок)/.test(text) ? ["queue" as const] : [])];
}

const SHOWN_PARTS = 3;
/** runCheck and the review prompt keep this much of one observation; a longer file needs parts. */
const WHOLE_CHARS = 12_000;

/** Files of a folder git does not track (a sandbox, a plain folder). Links are not followed. */
async function plainFiles(root: string): Promise<string[]> {
  const found: string[] = [], queue: Array<{ folder: string; depth: number }> = [{ folder: "", depth: 0 }];
  while (queue.length && found.length < 2000) {
    const { folder, depth } = queue.shift()!;
    for (const entry of await readdir(join(root, folder), { withFileTypes: true }).catch(() => [])) {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isFile()) found.push(path);
      else if (entry.isDirectory() && depth < 4 && !IGNORED.test(`${path}/`)) queue.push({ folder: path, depth: depth + 1 });
    }
  }
  return found;
}

/**
 * The submitter's own file_content check keeps only the beginning of a long file, so the judge could never confirm the
 * rest and finished work failed (25.12.2026: cases.json, contacts.json). The whole text follows in parts.
 */
export async function longFileProof(task: AgentTask, limit = MAX_CHANGE_PARTS): Promise<Array<{ path: string; checks: TaskCheck[] }>> {
  const plans: Array<{ path: string; checks: TaskCheck[] }> = [], workdir = task.workdir;
  if (!workdir) return plans;
  const root = await realpath(workdir).catch(() => undefined);
  let left = limit;
  for (const path of new Set((task.spec.checks ?? []).flatMap(check => check.type === "file_content" ? [check.path] : []))) {
    if (!root || left <= 0) break;
    if (PRIVATE.test(slash(path))) continue;
    const target = await realpath(resolve(workdir, path)).catch(() => undefined), inside = target ? relative(root, target) : "..";
    if (!target || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) continue;
    const info = await stat(target);
    if (!info.isFile() || info.size > 1024 * 1024) continue; // runCheck refuses these by itself.
    const length = (await readFile(target, "utf8")).length;
    if (length <= WHOLE_CHARS) continue;
    const parts = Math.min(left, Math.ceil(length / PART_CHARS)); left -= parts;
    plans.push({ path, checks: Array.from({ length: parts }, (_, index) => ({ type: "shown" as const, path: slash(inside), part: index + 1, parts })) });
  }
  return plans;
}

/** D-34: files and tests the judge asked for. What does not exist, is private or is ambiguous is said, never guessed. */
export async function askedProof(task: AgentTask): Promise<{ checks: TaskCheck[]; labels: string[]; missing: string[]; packages: string[] }> {
  const checks: TaskCheck[] = [], labels: string[] = [], missing: string[] = [], packages = new Set<string>(), workdir = task.workdir;
  if (!task.asked || !workdir) return { checks, labels, missing: task.asked ? [...task.asked.files, ...task.asked.tests] : [], packages: [] };
  const listed = await gitTopLevel(workdir) ? (await git(workdir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).split("\0").filter(Boolean) : [];
  // A task's sandbox is ignored by git or stands outside any repository: its files are listed directly.
  const known = [...new Set((listed.length ? listed : await plainFiles(workdir)).map(slash))];
  const find = (name: string, endings = [""]) => {
    const wanted = slash(name).replace(/^\.\//, "");
    for (const ending of endings) { const found = known.filter(path => path === wanted + ending || path.endsWith(`/${wanted}${ending}`)); if (found.length) return found.find(path => path === wanted + ending) ?? (found.length === 1 ? found[0] : undefined); }
    return undefined;
  };
  for (const name of task.asked.files) {
    const at = /^(.*?):(\d{1,6})(?:-\d+)?$/.exec(name), path = find(at ? at[1]! : name);
    if (!path || PRIVATE.test(path) || IGNORED.test(path) || !TEXT.test(path) || !await exists(join(workdir, path))) { missing.push(name); continue; }
    if (at) checks.push({ type: "shown", path, line: Number(at[2]) });
    else { const parts = Math.min(task.asked.files.length > 5 ? 2 : SHOWN_PARTS, Math.max(1, Math.ceil((await readFile(join(workdir, path), "utf8")).length / PART_CHARS))); for (let part = 1; part <= parts; part++) checks.push({ type: "shown", path, part, parts }); }
  }
  const groups = new Map<string, string[]>();
  for (const name of task.asked.tests) {
    const path = find(name, ["", ".test.ts", ".test.tsx"]), folder = path && TEST.test(path) ? await packageOf(workdir, path) : undefined;
    if (!path || !folder || task.spec.permissions?.shell === "none") { missing.push(name); continue; }
    groups.set(folder, [...(groups.get(folder) ?? []), path.slice(folder.length + 1)]);
  }
  for (const [folder, tests] of groups) {
    const own = /"vitest"/.test(await readFile(join(workdir, folder, "package.json"), "utf8").catch(() => "{}"));
    checks.push({ type: "command", command: "node", args: [own ? "node_modules/vitest/vitest.mjs" : `${"../".repeat(folder.split("/").length)}node_modules/vitest/vitest.mjs`, "run", "--silent", "--reporter=verbose", ...new Set(tests)], cwd: folder, timeoutMs: 600_000, isolated: true });
    packages.add(folder);
  }
  if (checks.length) labels.push(`по просьбе судьи: ${[...task.asked.files, ...task.asked.tests].filter(name => !missing.includes(name)).map(name => basename(name)).join(", ")}`);
  return { checks, labels, missing, packages: [...packages] };
}

/** One asked file: the place around the line, or a part of the whole text. */
export async function shownText(workdir: string, check: Extract<TaskCheck, { type: "shown" }>): Promise<string> {
  const text = await readFile(join(workdir, check.path), "utf8"), lines = text.split(/\r?\n/);
  if (check.line) { const from = Math.max(0, check.line - 40); return `${check.path}, lines ${from + 1}-${Math.min(lines.length, check.line + 90)} of ${lines.length}\n${lines.slice(from, check.line + 90).join("\n")}`.slice(0, PART_CHARS); }
  const part = check.part ?? 1, parts = check.parts ?? 1, rest = text.length - PART_CHARS * parts;
  let json = "";
  if (parts > 1 && /\.json$/i.test(check.path)) try { JSON.parse(text.replace(/^\uFEFF/, "")); json = "; the server parsed the whole file: valid JSON"; } catch (error) { json = `; the server parsed the whole file: INVALID JSON (${String(error).slice(0, 200)})`; }
  return `${check.path}, part ${part} of ${parts}${json}${rest > 0 && part === parts ? `; ${rest} more characters are not shown, ask for "path:line"` : ""}\n${text.slice(PART_CHARS * (part - 1), PART_CHARS * part)}`;
}

export async function planProof(task: AgentTask, limit = 28): Promise<ProofPlan> {
  const { files: result, report, base, git: repo } = await resultFiles(task);
  // The report is not merged, but the judge reads it like any other changed file.
  const files = report ? [...result, report] : result;
  const checks: TaskCheck[] = [], labels: string[] = [], omitted: string[] = [], packages = new Set<string>();
  const workdir = task.workdir;
  const code = files.filter(path => CODE.test(path));
  if (workdir && code.length && task.spec.permissions?.shell !== "none") {
    const groups = new Map<string, string[]>();
    for (const path of code) { const folder = await packageOf(workdir, path); if (folder) groups.set(folder, [...(groups.get(folder) ?? []), path]); }
    for (const [folder, paths] of groups) {
      if (await exists(join(workdir, folder, "tsconfig.json")) && paths.some(path => /\.[cm]?tsx?$/.test(path))) {
        checks.push({ type: "command", command: "node", args: ["node_modules/typescript/bin/tsc", "-p", `${folder}/tsconfig.json`, "--noEmit"], timeoutMs: 300_000, isolated: true });
        labels.push(`типы: ${folder}`); packages.add(folder);
      }
      const tests = new Set<string>();
      for (const path of paths) {
        if (TEST.test(path)) { if (await exists(join(workdir, path))) tests.add(path); continue; }
        const stem = path.slice(0, -extname(path).length);
        for (const candidate of [`${stem}.test.ts`, `${stem}.test.tsx`]) if (await exists(join(workdir, candidate))) tests.add(candidate);
      }
      const manifest = await readFile(join(workdir, folder, "package.json"), "utf8").catch(() => "{}");
      if (tests.size && /"vitest"/.test(manifest + await readFile(join(workdir, "package.json"), "utf8").catch(() => ""))) {
        const local = /"vitest"/.test(manifest) ? "node_modules/vitest/vitest.mjs" : `${"../".repeat(folder.split("/").length)}node_modules/vitest/vitest.mjs`;
        checks.push({ type: "command", command: "node", args: [local, "run", "--silent", "--reporter=basic", ...[...tests].slice(0, 12).map(path => path.slice(folder.length + 1))], cwd: folder, timeoutMs: 600_000, isolated: true });
        labels.push(`тесты: ${[...tests].slice(0, 12).map(path => basename(path)).join(", ")}`); packages.add(folder);
      }
    }
    for (const path of code.filter(path => /\.[cm]js$/.test(path)).slice(0, 4)) if (await exists(join(workdir, path))) checks.push({ type: "command", command: "node", args: ["--check", path], isolated: true });
  }
  if (workdir && files.includes("docs/WORKSHOP-PASSPORT.md") && await exists(join(workdir, "scripts/passport-check.mjs"))) {
    checks.push({ type: "command", command: "node", args: ["scripts/passport-check.mjs"], isolated: true }); labels.push("паспорт Мастерской");
  }
  if (task.asked) { const asked = await askedProof(task); checks.push(...asked.checks.slice(0, 22)); labels.push(...asked.labels); task.asked.missing = asked.missing; for (const folder of asked.packages) packages.add(folder); }
  for (const service of servicesNamed(task.spec)) { checks.push({ type: "service_state", service }); labels.push(service === "queue" ? "состояние очереди" : "состояние Технорадара"); }
  for (const probe of liveProbesFor(task.spec, files)) { checks.push({ type: "live", probe, files: probe === "launcher_page" || probe === "knowledge_graph" ? files : [] }); labels.push(LIVE_PROBE_LABELS[probe]); }
  if (workdir && repo && namedPlaces(task.result?.summary ?? "").length) { checks.push({ type: "named_code" }); labels.push("места кода, названные в отчёте"); }
  // Production code first: when the budget of parts ends, documents are left out before sources, and the omission is stated.
  const rank = (path: string) => TEST.test(path) ? 1 : CODE.test(path) ? 0 : path.startsWith("docs/") || path.endsWith(".md") ? 3 : 2;
  let parts = 0, shown = 0;
  for (const path of [...files].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
    if (!workdir) break;
    if (/\.(png|jpe?g)$/i.test(path) && checks.length < limit - 1) { checks.push({ type: "image", path }); shown++; continue; }
    const text = PRIVATE.test(path) || !TEXT.test(path) ? undefined : await changeText(workdir, path, repo ? base : undefined).catch(() => undefined);
    const count = text === undefined ? 0 : Math.max(1, Math.ceil(text.length / PART_CHARS));
    if (!count || parts + count > MAX_CHANGE_PARTS || checks.length + count > limit - 1) { omitted.push(path); continue; }
    for (let part = 1; part <= count; part++) checks.push({ type: "change", path, part, parts: count, ...(repo && base ? { base } : {}) });
    parts += count; shown++;
  }
  if (shown) labels.unshift(`изменения: ${shown} из ${files.length} файлов`);
  // The saved answer is the deliverable of a text task; for code it only tells the reviewer what is claimed.
  // An order without a declared kind and without a folder («summarize this») has nothing but its answer.
  if (!files.length && (!task.workdir || (task.spec.requirements?.kind ?? inferTaskKind(task.spec)) !== "code_edit") && task.result?.summary?.trim()) { checks.push({ type: "report", omitted: [] }); labels.push("сохранённый ответ"); }
  else if (files.length) checks.push({ type: "change_list", files, omitted });
  return { checks, labels, omitted, packages: [...packages] };
}

export type Preparation = { ok: true; detail: string } | { ok: false; needsNetwork: boolean; detail: string };

/** Environment without the owner's tokens and API keys: checks execute code that an agent has just written. */
export function isolatedEnv(): NodeJS.ProcessEnv {
  const allowed = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "NUMBER_OF_PROCESSORS", "TEMP", "TMP", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "LANG"]);
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key.toUpperCase()))), CI: "1", NO_COLOR: "1", COREPACK_ENABLE_NETWORK: "0" };
}

function run(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal, env = isolatedEnv()): Promise<{ code: number | null; output: string }> {
  return new Promise(resolve => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env });
    let output = "";
    const add = (chunk: unknown) => { output = (output + String(chunk)).slice(-8000); };
    child.stdout?.on("data", add); child.stderr?.on("data", add);
    const kill = () => { if (child.pid) killProcessTree(child.pid); };
    const timer = setTimeout(() => { add(`\n[timeout ${timeoutMs} ms]`); kill(); }, timeoutMs);
    signal?.addEventListener("abort", kill, { once: true });
    const done = (code: number | null) => { clearTimeout(timer); signal?.removeEventListener("abort", kill); resolve({ code, output }); };
    child.once("error", error => { add(error.message); done(null); });
    child.once("close", done);
  });
}

/**
 * A fresh git worktree has no node_modules. Install exactly its own lockfile from the local pnpm store, without scripts,
 * then build the workspace packages the checked ones import through dist/. Network only with the owner's explicit yes.
 */
export async function prepareEnvironment(workdir: string, packages: string[], options: { allowNetwork?: boolean; signal?: AbortSignal; exec?: typeof run } = {}): Promise<Preparation> {
  const exec = options.exec ?? run;
  if (!packages.length) return { ok: true, detail: "Подготовка не требуется." };
  if (await exists(join(workdir, "node_modules/.snarkroute-proof-ready"))) return { ok: true, detail: "Окружение уже подготовлено." };
  if (!await exists(join(workdir, "pnpm-lock.yaml"))) return await exists(join(workdir, "node_modules")) ? { ok: true, detail: "Используются установленные зависимости." } : { ok: false, needsNetwork: false, detail: "В рабочей копии нет ни node_modules, ни pnpm-lock.yaml." };
  const env = isolatedEnv();
  if (options.allowNetwork) delete env.COREPACK_ENABLE_NETWORK;
  if (!await exists(join(workdir, "node_modules/.modules.yaml"))) {
    const install = await exec(`pnpm install --frozen-lockfile ${options.allowNetwork ? "" : "--offline "}--ignore-scripts --reporter=append-only`, workdir, 300_000, options.signal, env);
    if (install.code !== 0) return { ok: false, needsNetwork: /NO_OFFLINE|offline/i.test(install.output) && !options.allowNetwork, detail: install.output.slice(-1500) };
  }
  const names: string[] = [];
  for (const folder of packages) { const name = JSON.parse(await readFile(join(workdir, folder, "package.json"), "utf8")).name; if (typeof name === "string" && /^[@a-z0-9/_.-]+$/i.test(name)) names.push(name); }
  if (names.length) {
    const build = await exec(`pnpm -r ${names.map(name => `--filter "${name}^..."`).join(" ")} --if-present --reporter=append-only run build`, workdir, 300_000, options.signal, env);
    if (build.code !== 0 && !/No projects matched/i.test(build.output)) return { ok: false, needsNetwork: false, detail: `Сборка рабочих пакетов: ${build.output.slice(-1500)}` };
  }
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(workdir, "node_modules/.snarkroute-proof-ready"), new Date().toISOString()).catch(() => undefined);
  return { ok: true, detail: "Зависимости поставлены из локального хранилища по lock-файлу." };
}
