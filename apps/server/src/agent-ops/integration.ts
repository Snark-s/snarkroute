import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isResultFile, planProof, prepareEnvironment, REPORT_FILE, resultFiles } from "./proof-plan";
import { AgentOpsError } from "./tasks";
import type { AgentIdentity, AgentTask, IntegrationState } from "./types";
import { git, runCheck } from "./workspace";

/** Every task writes its line into these two, so parallel results always meet here without contradicting each other. */
const PASSPORT = ["docs/WORKSHOP-PASSPORT.md", "docs/workshop-passport.json"];
/** Files the running server is made of: only these ask for a restart. */
const SERVER_SOURCE = /^(apps\/server\/src|packages|scripts|config)\/|^service-endpoints\.json$/;
const isServerSource = (path: string) => SERVER_SOURCE.test(path) && !/\.(test|spec)\.|\.md$/.test(path);
const VERSION = /\b(\d{4}-\d{2}-\d{2})\.(\d+)\b/;
const newer = (a: string, b: string) => { const [x, y] = [VERSION.exec(a)!, VERSION.exec(b)!]; return x[1]! > y[1]! || x[1] === y[1] && Number(x[2]) > Number(y[2]) ? a : b; };

/**
 * Brings an accepted result from the agent's worktree into the working Workshop. The merge and its checks happen in a
 * separate folder; the main branch only moves forward to a commit that has already passed. Never restarts anything.
 */
export class IntegrationService {
  private readonly active = new Map<string, Promise<void>>();
  /** The main revision a stopped transfer was last compared with: git is asked again only when main moves on. */
  private readonly comparedStops = new Map<string, string>();
  /** One integration per repository: each must be checked against the result of the previous one. */
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: { folder: string; get: (id: string) => AgentTask; record: (task: AgentTask, state: IntegrationState, message: string) => Promise<void>;
    /** The last automatic restart that was taken back (scripts/auto-integration-guard.mjs). */
    rolledBack?: () => Promise<Array<{ id: string; merged: string }>>;
    launchedRevision?: () => string | undefined; prepare?: typeof prepareEnvironment; now?: () => number }) {}

  private at() { return new Date(this.deps.now?.() ?? Date.now()).toISOString(); }

  async start(id: string, identity: AgentIdentity): Promise<AgentTask> {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Перенос результата в Мастерскую подтверждает владелец.", {}, 403);
    return this.begin(id, false);
  }

  /** D-36: the owner's standing permission. Called by auto-integration.ts only, no route leads here. */
  automatic(id: string): Promise<AgentTask> { return this.begin(id, true); }

  async restartProblem(id: string, reason: string): Promise<void> {
    const task = this.deps.get(id);
    if (task.integration?.state === "applied") await this.deps.record(task, { ...task.integration, reason, auto: undefined, at: this.at() }, reason);
  }

  private async begin(id: string, auto: boolean): Promise<AgentTask> {
    const task = this.deps.get(id), rolledBack = task.integration?.rolledBack;
    if (task.state !== "verified" || !task.worktree) throw new AgentOpsError("BAD_STATE", "Перенести можно проверенный результат из отдельной рабочей копии.");
    if (task.integration?.state === "applied") throw new AgentOpsError("BAD_STATE", "Этот результат уже в основной ветке.");
    if (this.active.has(id)) return task;
    await this.deps.record(task, { state: "checking", at: this.at(), files: [], ...(auto ? { auto } : {}), ...(rolledBack ? { rolledBack } : {}) }, "Проверяю результат вместе с текущей основной веткой.");
    const run = this.queue.then(() => this.integrate(task, auto, rolledBack)).catch(error => this.deps.record(task, { state: "failed", at: this.at(), files: task.integration?.files ?? [], ...(rolledBack ? { rolledBack } : {}), reason: error instanceof Error ? error.message.slice(0, 1500) : String(error) }, "Перенос остановлен, основная ветка не изменена."));
    this.queue = run; this.active.set(id, run);
    void run.finally(() => this.active.delete(id));
    return task;
  }

  drain(): Promise<void> { return this.queue; }

  private async integrate(task: AgentTask, auto: boolean, rolledBack?: string): Promise<void> {
    const { repo, path: worktree, branch } = task.worktree!;
    const stop = (state: "conflict" | "failed" | "blocked", reason: string, files: string[], retry = false) => this.deps.record(task, { state, at: this.at(), files, ...(retry ? { retry } : {}), ...(rolledBack ? { rolledBack } : {}), reason: reason.slice(0, 1500) }, reason.slice(0, 600));
    const { files } = await resultFiles(task);
    const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const target = (await git(repo, ["branch", "--show-current"])).trim();
    if (!target) return stop("blocked", "В основной папке не выбрана ветка: сначала верни её на основную.", files);
    // Only the files of the result are committed. Reports and dependencies stay behind.
    if (files.length) {
      // The list is counted from the base, so it also names files the task has already removed and committed.
      // Git refuses the whole add for such a path; a removal not yet staged is still in the index and stays.
      const present = (await git(worktree, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...files])).split("\0").filter(Boolean);
      if (present.length) await git(worktree, ["add", "-A", "--", ...present]);
      if ((await git(worktree, ["diff", "--cached", "--name-only"])).trim()) await git(worktree, ["commit", "--no-verify", "-m", `${task.title}`, "-m", `Task ${task.id}. Independently accepted by the Workshop Acceptor.`], 60_000);
    }
    const commit = (await git(worktree, ["rev-parse", "HEAD"])).trim();
    const within = (older: string, newer: string) => git(repo, ["merge-base", "--is-ancestor", older, newer]).then(() => true, () => false);
    if (!rolledBack && await within(commit, head)) {
      // Already merged by hand and already running: there is nothing to publish or restart.
      const running = this.deps.launchedRevision?.();
      if (running && await within(commit, running)) return this.deps.record(task, { state: "applied", at: this.at(), commit, merged: head, files, running: "confirmed" }, "Результат уже был в основной ветке и работает.");
      return this.applied(task, commit, head, files, auto);
    }

    await mkdir(this.deps.folder, { recursive: true });
    const folder = join(this.deps.folder, `merge-${task.id}`);
    await git(repo, ["worktree", "remove", "--force", folder]).catch(() => undefined);
    await git(repo, ["worktree", "add", "--detach", folder, head], 120_000);
    try {
      let merged = rolledBack ? await this.mergeAgain(folder, rolledBack, head, commit, `Merge ${branch} again: ${task.title}`) : await git(folder, ["merge", "--no-ff", "--no-verify", "-m", `Merge ${branch}: ${task.title}`, commit], 120_000).then(() => true, () => false);
      merged = await this.keepMainReport(folder, head, merged, `Merge ${branch}: ${task.title}`);
      if (!merged && !await this.mergePassport(folder, `Merge ${branch}: ${task.title}`)) {
        const conflicts = (await git(folder, ["diff", "--name-only", "--diff-filter=U"])).split(/\r?\n/).filter(Boolean);
        return conflicts.length ? stop("conflict", `Эти файлы с тех пор изменились и в основной ветке: ${conflicts.join(", ")}. Нужно согласовать правки.`, files) : stop("failed", "Git не смог объединить ветки.", files);
      }
      const result = (await git(folder, ["rev-parse", "HEAD"])).trim();
      const changed = (await git(folder, ["diff", "--name-only", "-z", head, result])).split("\0").filter(Boolean);
      if (changed.some(path => /(^|\/)(pnpm-lock\.yaml|package\.json)$/.test(path))) return stop("blocked", "Результат меняет состав зависимостей. Их установка в рабочую Мастерскую требует отдельного решения.", changed);
      // The merged version is what will run, so it is checked, not only the agent's branch.
      const plan = await planProof({ ...task, workdir: folder, worktree: { path: folder, branch, repo }, attempts: [{ n: 1, executor: "integration", startedAt: this.at(), baseline: { kind: "git", head, entries: {}, capturedAt: this.at() } }] });
      const ready = await (this.deps.prepare ?? prepareEnvironment)(folder, plan.packages);
      if (!ready.ok) return stop("failed", `Объединённую версию не удалось подготовить к проверке: ${ready.detail.slice(-700)}`, changed);
      for (const check of plan.checks.filter(item => item.type === "command")) {
        const outcome = await runCheck(check, folder);
        if (!outcome.ok) return stop("failed", `Вместе с основной веткой проверка не проходит: ${outcome.detail.slice(-900)}`, changed);
      }
      const dirty = (await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).split("\0").filter(Boolean).map(line => line.slice(3));
      const overlap = changed.filter(path => dirty.includes(path));
      if (overlap.length) return stop("blocked", `В основной папке есть незавершённые правки этих же файлов: ${overlap.slice(0, 8).join(", ")}. Их сохранность важнее, перенос не выполнялся.`, changed);
      if ((await git(repo, ["rev-parse", "HEAD"])).trim() !== head) return stop("failed", "Пока шла проверка, основная ветка изменилась. Повтори перенос.", changed, true);
      await git(repo, ["merge", "--ff-only", result], 120_000);
      return await this.applied(task, commit, result, changed, auto);
    } finally {
      await git(repo, ["worktree", "remove", "--force", folder], 120_000).catch(() => undefined);
    }
  }

  /**
   * Agents commit their answer.md, so the merge brings it along and two reports always conflict (YuE2-Studio, 27.12.2026).
   * Main keeps its own report, or none. Any other conflict stays as it was.
   */
  private async keepMainReport(folder: string, head: string, merged: boolean, message: string): Promise<boolean> {
    const touched = merged ? (await git(folder, ["diff", "--name-only", head, "HEAD", "--", REPORT_FILE])).trim()
      : (await git(folder, ["ls-files", "--unmerged", "--", REPORT_FILE])).trim() || (await git(folder, ["diff", "--name-only", "--cached", head, "--", REPORT_FILE])).trim();
    if (!touched) return merged;
    if (await git(folder, ["cat-file", "-e", `${head}:${REPORT_FILE}`]).then(() => true, () => false)) await git(folder, ["checkout", head, "--", REPORT_FILE]);
    else { await git(folder, ["rm", "-q", "-f", "--ignore-unmatch", "--", REPORT_FILE]); await rm(join(folder, REPORT_FILE), { force: true }); }
    if (merged) { await git(folder, ["commit", "--amend", "--no-edit", "--no-verify", "-q", "--allow-empty"], 60_000); return true; }
    if ((await git(folder, ["diff", "--name-only", "--diff-filter=U"])).trim()) return false;
    await git(folder, ["commit", "--no-verify", "-q", "--allow-empty", "-m", message], 60_000);
    return true;
  }

  /**
   * The passport keeps many entries in one long line, which git sees as one change. Here it is merged entry by entry; two
   * different edits of the same entry stay a conflict. The version becomes the next one after the newer of the two.
   */
  private async mergePassport(folder: string, message: string): Promise<boolean> {
    const conflicts = (await git(folder, ["diff", "--name-only", "--diff-filter=U"])).split(/\r?\n/).filter(Boolean);
    if (!conflicts.length || conflicts.some(path => !PASSPORT.includes(path))) return false;
    const version = async (ref: string) => (JSON.parse(await git(folder, ["show", `${ref}:${PASSPORT[1]}`])) as { passportVersion: string }).passportVersion;
    const top = newer(await version("HEAD"), await version("MERGE_HEAD")).replace(VERSION, (_all, day: string, n: string) => `${day}.${Number(n) + 1}`);
    const mark = "\u0001", files = [1, 2, 3].map(stage => join(folder, `.passport-${stage}`));
    try {
      for (const path of conflicts) {
        for (const [index, file] of files.entries()) {
          const text = (await git(folder, ["show", `:${index + 1}:${path}`])).replaceAll("\r\n", "\n");
          await writeFile(file, text.replace(/(Версия паспорта: |"passportVersion": ")\d{4}-\d{2}-\d{2}\.\d+/, "$1VERSION").replaceAll(" · ", ` · ${mark}\n`));
        }
        // Exit code is the number of conflicts; the text is needed in any case.
        const text = await git(folder, ["merge-file", "-p", "--diff3", files[1]!, files[0]!, files[2]!]).catch((error: { stdout?: string }) => String(error.stdout ?? ""));
        // Two entries added at the same place are both kept; anything else that met stays for the owner.
        const both = text.replace(/^<<<<<<< .*\n([\s\S]*?)^\|\|\|\|\|\|\| .*\n=======\n([\s\S]*?)^>>>>>>> .*\n/gm, "$1$2");
        if (!both || /^(<{7}|\|{7}|>{7}) /m.test(both)) return false;
        await writeFile(join(folder, path), both.replaceAll(`${mark}\n`, "").replace("VERSION", top));
      }
      for (const path of PASSPORT) if (!conflicts.includes(path)) { const file = join(folder, path); await writeFile(file, (await readFile(file, "utf8")).replace(/(Версия паспорта: |"passportVersion": ")\d{4}-\d{2}-\d{2}\.\d+/, `$1${top}`)); }
    } finally { for (const file of files) await rm(file, { force: true }); }
    await git(folder, ["add", "--", ...PASSPORT]);
    await git(folder, ["commit", "--no-verify", "-q", "-m", message], 60_000);
    return true;
  }

  /** Git thinks a taken-back result is already merged, so its changes are counted from the point it first branched off. */
  private async mergeAgain(folder: string, before: string, head: string, commit: string, message: string): Promise<boolean> {
    const base = (await git(folder, ["merge-base", `${before}^1`, `${before}^2`])).trim();
    const tree = await git(folder, ["merge-tree", "--write-tree", `--merge-base=${base}`, head, commit]).then(text => text.trim().split(/\r?\n/)[0]!, () => undefined);
    if (!tree) throw new Error("Правки этого результата пересеклись с нынешней основной веткой. Нужно согласовать.");
    await git(folder, ["checkout", "--detach", "-q", (await git(folder, ["commit-tree", tree, "-p", head, "-p", commit, "-m", message])).trim()]);
    return true;
  }

  private async applied(task: AgentTask, commit: string, merged: string, files: string[], auto = false): Promise<void> {
    const repo = task.worktree!.repo;
    // The server runs packages through dist/, which git does not carry.
    const packages = [...new Set(files.flatMap(path => /^(packages\/(?:adapters\/)?[^/]+)\/src\//.exec(path)?.[1] ?? []))];
    for (const folder of packages) {
      const name = JSON.parse(await readFile(join(repo, folder, "package.json"), "utf8")).name as string;
      const built = await runCheck({ type: "command", command: "pnpm", args: ["--filter", name, "run", "build"], isolated: true, timeoutMs: 300_000 }, repo);
      if (!built.ok) { await this.deps.record(task, { state: "applied", at: this.at(), commit, merged, files, server: true, ui: false, running: "restart_required", reason: `Код перенесён, но пакет ${name} не собрался: ${built.detail.slice(-600)}` }, "Код перенесён, но сборка пакета не прошла."); return; }
    }
    const server = files.some(isServerSource);
    const ui = files.some(path => /^apps\/launcher\/(src|public|index\.html)/.test(path) && !/\.(test|spec)\./.test(path));
    // The restart button replaces the server only; the page is built and published by the launcher's own command.
    if (ui) {
      const published = await runCheck({ type: "command", command: "node", args: ["scripts/start-launcher.mjs", "--frontend-only"], timeoutMs: 300_000 }, repo);
      if (!published.ok) { await this.deps.record(task, { state: "applied", at: this.at(), commit, merged, files, server, ui, running: "restart_required", reason: `Код перенесён, но интерфейс не собрался: ${published.detail.slice(-600)}` }, "Код перенесён, но интерфейс не собрался."); return; }
    }
    const restart = server;
    await this.deps.record(task, { state: "applied", at: this.at(), commit, merged, files, server, ui, running: restart ? "restart_required" : "confirmed", ...(auto ? { auto } : {}) },
      restart ? "Результат в основной ветке. Чтобы он заработал, нужен перезапуск SnarkRoute." : ui ? "Результат в основной ветке, интерфейс обновлён. Обнови страницу." : "Результат в основной ветке, перезапуск не нужен.");
  }

  /**
   * A stopped transfer whose branch somebody has since merged by hand is already done, yet its card kept asking the owner
   * (YuE2-Studio, 27.12.2026). Cheap enough for every pass of the clock: one git call per repository while main stands still.
   */
  async syncStopped(tasks: AgentTask[]): Promise<void> {
    const stopped = tasks.filter(task => task.worktree && task.integration && ["conflict", "failed", "blocked"].includes(task.integration.state) && !task.integration.rolledBack && !this.active.has(task.id));
    const heads = new Map<string, string>(), revision = this.deps.launchedRevision?.();
    for (const task of stopped) try {
      const { repo, path } = task.worktree!, state = task.integration!;
      if (!heads.has(repo)) heads.set(repo, (await git(repo, ["rev-parse", "HEAD"])).trim());
      const main = heads.get(repo)!, episode = `${state.state}:${state.at}:${main}`;
      if (this.comparedStops.get(task.id) === episode) continue;
      this.comparedStops.set(task.id, episode);
      const within = (commit: string, target: string) => git(repo, ["merge-base", "--is-ancestor", commit, target]).then(() => true, () => false);
      const tip = (await git(path, ["rev-parse", "HEAD"])).trim();
      if (!await within(tip, main)) continue;
      // Something the branch does not hold yet would be lost with a closed card.
      const loose = (await git(path, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"])).split("\0").filter(Boolean).map(line => line.slice(3));
      if (loose.some(isResultFile)) continue;
      const named = state.files.filter(isResultFile), files = named.length ? named : (await resultFiles(task)).files;
      if (this.active.has(task.id) || task.integration !== state) continue;
      const running = !files.some(isServerSource) || revision && await within(tip, revision) ? "confirmed" as const : "restart_required" as const;
      await this.deps.record(task, { state: "applied", at: this.at(), commit: tip, merged: main, files, running }, "Результат уже был в основной ветке, карточка закрыта.");
    } catch { /* A removed worktree says nothing about the result: the card stays as it is. */ }
  }

  /** After a start: which applied results does this process actually run, and which integrations did a crash interrupt. */
  async reconcile(tasks: AgentTask[]): Promise<void> {
    const revision = this.deps.launchedRevision?.(), back = await this.deps.rolledBack?.().catch(() => []) ?? [];
    for (const task of tasks) {
      const state = task.integration;
      if (!state || !task.worktree) continue;
      // The merge stays in history after a rollback, so ancestry would say "running". The guard's record is stronger.
      if (state.state === "applied" && state.running === "restart_required" && back.some(item => item.id === task.id && item.merged === state.merged)) {
        await this.deps.record(task, { state: "failed", at: this.at(), files: state.files, commit: state.commit, rolledBack: state.merged, reason: "После переноса сервер не запустился, поэтому возвращён код, который работал до перезапуска. В том же перезапуске могли быть и другие результаты." }, "Перенос отменён: новая версия сервера не запустилась.");
        continue;
      }
      if (state.state === "checking" && !this.active.has(task.id)) await this.deps.record(task, { ...state, state: "failed", at: this.at(), auto: undefined, retry: true, reason: "Перенос прервался при перезапуске. Его можно безопасно повторить." }, "Перенос прерван перезапуском.");
      if (state.state === "applied" && state.running === "restart_required" && !state.reason && revision && state.merged
        && await git(task.worktree.repo, ["merge-base", "--is-ancestor", state.merged, revision]).then(() => true, () => false))
        await this.deps.record(task, { ...state, running: "confirmed", at: this.at() }, `Запущенный сервер содержит этот результат: ревизия ${revision.slice(0, 8)}.`);
    }
    await this.syncStopped(tasks);
  }
}
