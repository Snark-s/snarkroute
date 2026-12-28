import { resolve } from "node:path";
import type { ApplyRun } from "../services/workshop-apply";
import type { IntegrationService } from "./integration";
import { resultFiles } from "./proof-plan";
import type { AgentOpsStore } from "./store";
import { autoMove, movesByItself } from "./task-view";
import type { AgentTask } from "./types";

/**
 * D-36 (owner, 24.12.2026): the Workshop itself brings checked results into main and restarts SnarkRoute. One pass of the
 * common clock does at most one thing: accept a result whose only gap is a live look, merge one result, or start one
 * restart for everything merged. It owns no merging, building or restarting of its own: IntegrationService, WorkshopApply
 * and ServiceRestart do that with all their checks, and a refusal of theirs is left for the owner with its reason.
 */
const STATE = "auto-integration";
export const PATIENCE_MS = 30 * 60_000;
const RETRIES = 3;
/** The rules and the machinery that applies them: a result that touches these is moved only by the owner's button. */
const PROTECTED = /^(docs\/decisions\/|AGENTS\.md$|CLAUDE\.md$|service-endpoints\.json$|(.*\/)?(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$|scripts\/(auto-integration|workshop-rollback|workshop-source|launcher|start-launcher)|apps\/server\/src\/agent-ops\/(auto-integration|integration|accept|proof-plan|service-restart|owner-grants|money|provider-spend|agents|task-view)|apps\/server\/src\/services\/(workshop-apply|workshop-version|launcher-restart))/;

type Saved = { enabled: boolean; waitingSince?: string; note?: string; failedRun?: string; failedHead?: string };
export type AutoIntegrationView = { enabled: boolean; note: string; waitingRestart: number };
export type AutoIntegrationDeps = {
  root: string;
  store: Pick<AgentOpsStore, "readState" | "writeState">;
  tasks: { list(): AgentTask[]; workingTasks(): Array<{ id: string; title: string }>; acceptLiveLeft(id: string): Promise<AgentTask>; holdAutoMove(id: string, reason: string): Promise<void> };
  integration: Pick<IntegrationService, "automatic" | "reconcile" | "restartProblem" | "syncStopped">;
  /** Heavy programs, leases and generations a restart would cut or orphan. Unreadable means busy. */
  busy: () => Promise<string[]>;
  code: () => Promise<{ head?: string; branch?: string; dirty?: boolean; stale: boolean }>;
  apply: { latest(): Promise<ApplyRun | undefined>; start(options: { only: string[]; by: "auto" }): Promise<ApplyRun> };
  /** Why a restart is not allowed right now (interval, daily ceiling); nothing is logged by asking. */
  restartRefusal: () => Promise<string | undefined>;
  now?: () => number;
};

export class AutoIntegration {
  private readonly tries = new Map<string, number>();
  private saved?: Saved;
  constructor(private readonly deps: AutoIntegrationDeps) {}

  private now() { return this.deps.now?.() ?? Date.now(); }
  private async load(): Promise<Saved> {
    this.saved ??= { enabled: true, ...await this.deps.store.readState<Partial<Saved>>(STATE, {}) };
    autoMove.root = this.saved.enabled ? resolve(this.deps.root) : undefined;
    return this.saved;
  }
  private async save(update: Partial<Saved>) {
    const before = await this.load(), next = { ...before, ...update };
    if (JSON.stringify(next) === JSON.stringify(before)) return;
    this.saved = next; autoMove.root = next.enabled ? resolve(this.deps.root) : undefined;
    await this.deps.store.writeState(STATE, next);
  }

  init() { return this.load(); }
  async set(enabled: boolean): Promise<AutoIntegrationView> { await this.save({ enabled, note: undefined, waitingSince: undefined, failedHead: undefined }); return this.view(); }
  async view(): Promise<AutoIntegrationView> {
    const { enabled, note } = await this.load();
    return { enabled, note: enabled ? note ?? "Переносить сейчас нечего." : "Выключено: готовое переносишь и перезапускаешь ты.", waitingRestart: this.pending().length };
  }

  private pending() { return this.deps.tasks.list().filter(task => task.integration?.state === "applied" && task.integration.auto && task.integration.running === "restart_required" && !task.integration.reason); }

  async tick(): Promise<string> {
    // Only tells the truth about what is already merged, so it does not depend on the switch.
    await this.deps.integration.syncStopped(this.deps.tasks.list());
    const state = await this.load();
    if (!state.enabled) return "выключено";
    const run = await this.deps.apply.latest();
    if (run && ["running", "waiting_work", "restarting"].includes(run.state)) return "изменения уже применяются";
    if (run?.by === "auto" && run.state === "failed" && run.id !== state.failedRun) await this.restartFailed(run);
    const moved = await this.move();
    if (moved) { await this.save({ note: moved }); return moved; }
    const said = await this.restart();
    await this.save({ note: said });
    return said ?? "переносить нечего";
  }

  /** One result per pass, so that each is checked against main with the previous one already in it. */
  private async move(): Promise<string | undefined> {
    const tasks = this.deps.tasks.list();
    if (tasks.some(task => task.integration?.state === "checking")) return "Проверяю готовый результат вместе с основной веткой.";
    for (const task of tasks) {
      const again = task.integration?.state === "failed" && task.integration.retry && (this.tries.get(task.id) ?? 0) < RETRIES;
      if (!movesByItself(task) && !again) continue;
      const files = [...new Set([...(await resultFiles(task).catch(() => ({ files: [] as string[] }))).files, ...(task.result?.changedFiles ?? [])])];
      const guarded = files.filter(path => PROTECTED.test(path.replaceAll("\\", "/")));
      if (guarded.length) { await this.deps.tasks.holdAutoMove(task.id, `Меняет правила или зависимости Мастерской (${guarded.slice(0, 4).join(", ")}): такое переносится только по твоей кнопке.`); continue; }
      if (task.state === "paused") await this.deps.tasks.acceptLiveLeft(task.id);
      this.tries.set(task.id, (this.tries.get(task.id) ?? 0) + 1);
      await this.deps.integration.automatic(task.id);
      return `Переношу «${task.title}».`;
    }
    return undefined;
  }

  private async restart(): Promise<string | undefined> {
    const waiting = this.pending();
    if (!waiting.length) { await this.save({ waitingSince: undefined }); return undefined; }
    const code = await this.deps.code(), state = await this.load();
    // Somebody has already restarted the server on this code: nothing to do but to record it.
    if (!code.stale) { await this.deps.integration.reconcile(this.deps.tasks.list()); return undefined; }
    if (code.head && code.head === state.failedHead) return "Перезапуск этой версии уже не удался, повторять его сама не буду.";
    if (!state.waitingSince) await this.save({ waitingSince: new Date(this.now()).toISOString() });
    const later = (why: string) => `Готово к перезапуску: ${waiting.length}. Жду: ${why}.`;
    if (code.branch !== "main") return later(`в основной папке открыта ветка ${code.branch ?? "неизвестно какая"}, а не main`);
    if (code.dirty !== false) return later("в исходниках сервера есть чьи-то незаконченные правки");
    const refusal = await this.deps.restartRefusal();
    if (refusal) return later(refusal);
    const busy = await this.deps.busy();
    if (busy.length) return later(`сейчас заняты ${busy.slice(0, 4).join(", ")}`);
    const working = this.deps.tasks.workingTasks();
    // A queue that never empties must not postpone the restart for ever: then nothing new starts and the running steps finish.
    if (working.length && this.now() - Date.parse((await this.load()).waitingSince!) < PATIENCE_MS) return later(`работают поручения: ${working.slice(0, 3).map(task => task.title).join(", ")}`);
    await this.deps.apply.start({ only: ["packages", "typecheck", "drain", "interface", "server"], by: "auto" });
    await this.save({ waitingSince: undefined });
    return `Перезапускаю SnarkRoute: новых результатов ${waiting.length}.`;
  }

  /** Told once, on the cards themselves; the same code is never restarted again without the owner. */
  private async restartFailed(run: ApplyRun) {
    const { head } = await this.deps.code().catch(() => ({ head: undefined }));
    for (const task of this.pending()) await this.deps.integration.restartProblem(task.id, `Перезапуск не удался: ${run.reason ?? "причина не записана"}`.slice(0, 900));
    await this.save({ failedRun: run.id, failedHead: head });
  }
}
