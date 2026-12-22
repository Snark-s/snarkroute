import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { planProof, prepareEnvironment, resultFiles } from "./proof-plan";
import { AgentOpsError } from "./tasks";
import type { AgentIdentity, AgentTask, IntegrationState } from "./types";
import { git, runCheck } from "./workspace";

/**
 * Brings an accepted result from the agent's worktree into the working Workshop. The merge and its checks happen in a
 * separate folder; the main branch only moves forward to a commit that has already passed. Never restarts anything.
 */
export class IntegrationService {
  private readonly active = new Map<string, Promise<void>>();
  /** One integration per repository: each must be checked against the result of the previous one. */
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: { folder: string; get: (id: string) => AgentTask; record: (task: AgentTask, state: IntegrationState, message: string) => Promise<void>;
    launchedRevision?: () => string | undefined; prepare?: typeof prepareEnvironment; now?: () => number }) {}

  private at() { return new Date(this.deps.now?.() ?? Date.now()).toISOString(); }

  async start(id: string, identity: AgentIdentity): Promise<AgentTask> {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Перенос результата в Мастерскую подтверждает владелец.", {}, 403);
    const task = this.deps.get(id);
    if (task.state !== "verified" || !task.worktree) throw new AgentOpsError("BAD_STATE", "Перенести можно проверенный результат из отдельной рабочей копии.");
    if (task.integration?.state === "applied") throw new AgentOpsError("BAD_STATE", "Этот результат уже в основной ветке.");
    if (this.active.has(id)) return task;
    await this.deps.record(task, { state: "checking", at: this.at(), files: [] }, "Проверяю результат вместе с текущей основной веткой.");
    const run = this.queue.then(() => this.integrate(task)).catch(error => this.deps.record(task, { state: "failed", at: this.at(), files: task.integration?.files ?? [], reason: error instanceof Error ? error.message.slice(0, 1500) : String(error) }, "Перенос остановлен, основная ветка не изменена."));
    this.queue = run; this.active.set(id, run);
    void run.finally(() => this.active.delete(id));
    return task;
  }

  drain(): Promise<void> { return this.queue; }

  private async integrate(task: AgentTask): Promise<void> {
    const { repo, path: worktree, branch } = task.worktree!;
    const stop = (state: "conflict" | "failed" | "blocked", reason: string, files: string[]) => this.deps.record(task, { state, at: this.at(), files, reason: reason.slice(0, 1500) }, reason.slice(0, 600));
    const { files } = await resultFiles(task);
    const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const target = (await git(repo, ["branch", "--show-current"])).trim();
    if (!target) return stop("blocked", "В основной папке не выбрана ветка: сначала верни её на основную.", files);
    // Only the files of the result are committed. Reports and dependencies stay behind.
    if (files.length) {
      await git(worktree, ["add", "-A", "--", ...files]);
      if ((await git(worktree, ["diff", "--cached", "--name-only"])).trim()) await git(worktree, ["commit", "--no-verify", "-m", `${task.title}`, "-m", `Task ${task.id}. Independently accepted by the Workshop Acceptor.`], 60_000);
    }
    const commit = (await git(worktree, ["rev-parse", "HEAD"])).trim();
    if (await git(repo, ["merge-base", "--is-ancestor", commit, head]).then(() => true, () => false)) return this.applied(task, commit, head, files);

    await mkdir(this.deps.folder, { recursive: true });
    const folder = join(this.deps.folder, `merge-${task.id}`);
    await git(repo, ["worktree", "remove", "--force", folder]).catch(() => undefined);
    await git(repo, ["worktree", "add", "--detach", folder, head], 120_000);
    try {
      const merged = await git(folder, ["merge", "--no-ff", "--no-verify", "-m", `Merge ${branch}: ${task.title}`, commit], 120_000).then(() => true, () => false);
      if (!merged) {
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
      if ((await git(repo, ["rev-parse", "HEAD"])).trim() !== head) return stop("failed", "Пока шла проверка, основная ветка изменилась. Повтори перенос.", changed);
      await git(repo, ["merge", "--ff-only", result], 120_000);
      return await this.applied(task, commit, result, changed);
    } finally {
      await git(repo, ["worktree", "remove", "--force", folder], 120_000).catch(() => undefined);
    }
  }

  private async applied(task: AgentTask, commit: string, merged: string, files: string[]): Promise<void> {
    const repo = task.worktree!.repo;
    // The server runs packages through dist/, which git does not carry.
    const packages = [...new Set(files.flatMap(path => /^(packages\/(?:adapters\/)?[^/]+)\/src\//.exec(path)?.[1] ?? []))];
    for (const folder of packages) {
      const name = JSON.parse(await readFile(join(repo, folder, "package.json"), "utf8")).name as string;
      const built = await runCheck({ type: "command", command: "pnpm", args: ["--filter", name, "run", "build"], isolated: true, timeoutMs: 300_000 }, repo);
      if (!built.ok) { await this.deps.record(task, { state: "applied", at: this.at(), commit, merged, files, server: true, ui: false, running: "restart_required", reason: `Код перенесён, но пакет ${name} не собрался: ${built.detail.slice(-600)}` }, "Код перенесён, но сборка пакета не прошла."); return; }
    }
    const server = files.some(path => /^(apps\/server\/src|packages|scripts|config)\/|^service-endpoints\.json$/.test(path) && !/\.(test|spec)\.|\.md$/.test(path));
    const ui = files.some(path => /^apps\/launcher\/(src|public|index\.html)/.test(path) && !/\.(test|spec)\./.test(path));
    // The restart button replaces the server only; the page is built and published by the launcher's own command.
    if (ui) {
      const published = await runCheck({ type: "command", command: "node", args: ["scripts/start-launcher.mjs", "--frontend-only"], timeoutMs: 300_000 }, repo);
      if (!published.ok) { await this.deps.record(task, { state: "applied", at: this.at(), commit, merged, files, server, ui, running: "restart_required", reason: `Код перенесён, но интерфейс не собрался: ${published.detail.slice(-600)}` }, "Код перенесён, но интерфейс не собрался."); return; }
    }
    const restart = server;
    await this.deps.record(task, { state: "applied", at: this.at(), commit, merged, files, server, ui, running: restart ? "restart_required" : "confirmed" },
      restart ? "Результат в основной ветке. Чтобы он заработал, нужен перезапуск SnarkRoute." : ui ? "Результат в основной ветке, интерфейс обновлён. Обнови страницу." : "Результат в основной ветке, перезапуск не нужен.");
  }

  /** After a start: which applied results does this process actually run, and which integrations did a crash interrupt. */
  async reconcile(tasks: AgentTask[]): Promise<void> {
    const revision = this.deps.launchedRevision?.();
    for (const task of tasks) {
      const state = task.integration;
      if (!state || !task.worktree) continue;
      if (state.state === "checking" && !this.active.has(task.id)) await this.deps.record(task, { ...state, state: "failed", at: this.at(), reason: "Перенос прервался при перезапуске. Его можно безопасно повторить." }, "Перенос прерван перезапуском.");
      if (state.state === "applied" && state.running === "restart_required" && !state.reason && revision && state.merged
        && await git(task.worktree.repo, ["merge-base", "--is-ancestor", state.merged, revision]).then(() => true, () => false))
        await this.deps.record(task, { ...state, running: "confirmed", at: this.at() }, `Запущенный сервер содержит этот результат: ревизия ${revision.slice(0, 8)}.`);
    }
  }
}
