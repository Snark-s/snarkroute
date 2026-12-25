import type { AgentOpsStore } from "./store";
import type { ComputerMode } from "./types";

/**
 * E1: the Workshop's one clock for recurring agent work. Jobs are declared here (not in their own timers),
 * run one at a time per job, skip heavy work while the owner needs the computer, and persist their last run,
 * result and next due time so a restart neither repeats nor loses them. E2: schedules that still live elsewhere
 * (other apps, ChatGPT automations, housekeeping timers) are registered as observed sources, so the whole
 * picture is in one list without a second task registry and without taking them over silently.
 */
/** `weekday` (1 — понедельник … 7 — воскресенье, по Москве) makes a daily time weekly. */
export type ScheduleCadence = { everyMs: number } | { dailyAt: string; weekday?: number };
export type ScheduleJob = {
  id: string; title: string; owner: string; cadence: ScheduleCadence; class: "light" | "heavy";
  run: () => Promise<unknown>;
  /** e.g. the owner stopped the agent: the job is shown as paused and does not run. */
  enabled?: () => boolean | Promise<boolean>;
  note?: string;
  /** A pass that could not run now (busy computer, dropped connection) is repeated sooner than the next regular time. */
  retry?: { everyMs: number; times: number; when?: (error: unknown) => boolean };
  /** Not before this long after registration (after every restart), even if a persisted run is overdue. */
  firstDelayMs?: number;
};
export type ScheduleSource = { id: string; title: string; owner: string; cadence: string; where: string; kind: "in_process" | "external"; managedBy: string; plannedMove?: string };
export type ScheduleState = { lastStartedAt?: string; lastFinishedAt?: string; lastOk?: boolean; lastError?: string; lastSkipped?: string; runs: number; failures: number; nextDueAt?: string; /** Early repeats already made after the last failure. */ retries?: number };

const MOSCOW_OFFSET_MS = 3 * 60 * 60_000; // Europe/Moscow has no DST

export function nextDue(cadence: ScheduleCadence, after: number): number {
  if ("everyMs" in cadence) return after + cadence.everyMs;
  const [hours, minutes] = cadence.dailyAt.split(":").map(Number);
  const moscow = new Date(after + MOSCOW_OFFSET_MS);
  let due = Date.UTC(moscow.getUTCFullYear(), moscow.getUTCMonth(), moscow.getUTCDate(), hours, minutes) - MOSCOW_OFFSET_MS;
  if (due <= after) due += 24 * 60 * 60_000;
  if (cadence.weekday) while ((new Date(due + MOSCOW_OFFSET_MS).getUTCDay() || 7) !== cadence.weekday) due += 24 * 60 * 60_000;
  return due;
}

const WEEKDAYS = ["понедельникам", "вторникам", "средам", "четвергам", "пятницам", "субботам", "воскресеньям"];

export function cadenceLabel(cadence: ScheduleCadence): string {
  if ("dailyAt" in cadence && cadence.weekday) return `по ${WEEKDAYS[cadence.weekday - 1]} в ${cadence.dailyAt} МСК`;
  return "everyMs" in cadence ? (cadence.everyMs % 60_000 === 0 ? `каждые ${cadence.everyMs / 60_000} мин` : `каждые ${Math.round(cadence.everyMs / 1000)} с`) : `ежедневно в ${cadence.dailyAt} МСК`;
}

export class WorkshopScheduler {
  private jobs = new Map<string, ScheduleJob>();
  private notBefore = new Map<string, number>();
  private persistedAt = new Map<string, number>();
  private sources = new Map<string, ScheduleSource>();
  private running = new Map<string, Promise<void>>();
  private state: Record<string, ScheduleState> = {};
  private timer?: ReturnType<typeof setInterval>;
  private loaded = false;

  constructor(private readonly deps: { store: AgentOpsStore; mode: () => Promise<{ mode: ComputerMode; limits: { heavy: boolean } }>; now?: () => number; tickMs?: number }) {}
  private now() { return this.deps.now?.() ?? Date.now(); }

  register(job: ScheduleJob): void {
    if (this.jobs.has(job.id)) throw new Error(`Расписание ${job.id} уже зарегистрировано: второй источник тактов запрещён.`);
    if ("dailyAt" in job.cadence && !/^([01]\d|2[0-3]):[0-5]\d$/.test(job.cadence.dailyAt)) throw new Error(`dailyAt — ЧЧ:ММ по Москве: ${job.id}`);
    if ("dailyAt" in job.cadence && job.cadence.weekday !== undefined && ![1, 2, 3, 4, 5, 6, 7].includes(job.cadence.weekday)) throw new Error(`weekday — от 1 (понедельник) до 7 (воскресенье): ${job.id}`);
    if ("everyMs" in job.cadence && !(job.cadence.everyMs >= 1000)) throw new Error(`everyMs не меньше секунды: ${job.id}`);
    this.jobs.set(job.id, job);
    if (job.firstDelayMs) this.notBefore.set(job.id, this.now() + job.firstDelayMs);
  }
  observe(source: ScheduleSource): void { this.sources.set(source.id, source); }

  async init(): Promise<void> {
    this.state = await this.deps.store.readState<Record<string, ScheduleState>>("schedules", {});
    this.loaded = true;
  }
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? 5000); this.timer.unref?.();
    void this.tick();
  }
  close(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
  async drain(): Promise<void> { await Promise.allSettled([...this.running.values()]); }

  /** Runs every job that is due; a job never overlaps itself. */
  async tick(): Promise<void> {
    if (!this.loaded) await this.init();
    const now = this.now();
    for (const job of this.jobs.values()) {
      const state = this.state[job.id] ??= { runs: 0, failures: 0 };
      if (this.running.has(job.id)) continue;
      if ((this.notBefore.get(job.id) ?? 0) > now) continue;
      if (state.nextDueAt && Date.parse(state.nextDueAt) > now) continue;
      this.running.set(job.id, this.execute(job, state).finally(() => this.running.delete(job.id)));
    }
    // Jobs started by this tick may outlive it; a long job never blocks the others' next tick.
    await new Promise(resolve => setTimeout(resolve, 0));
  }

  async runNow(id: string): Promise<ScheduleState> {
    const job = this.jobs.get(id); if (!job) throw new Error(`Нет расписания ${id}.`);
    if (!this.loaded) await this.init();
    const state = this.state[id] ??= { runs: 0, failures: 0 };
    const pending = this.running.get(id) ?? this.execute(job, state, true).finally(() => this.running.delete(id));
    this.running.set(id, pending); await pending;
    return structuredClone(state);
  }

  private async execute(job: ScheduleJob, state: ScheduleState, manual = false): Promise<void> {
    const started = this.now();
    const previousOk = state.lastOk;
    let repeatAt: number | undefined;
    try {
      if (job.enabled && !(await job.enabled())) { state.lastSkipped = "приостановлено владельцем"; return; }
      if (job.class === "heavy") {
        const mode = await this.deps.mode();
        if (mode.mode === "owner_busy" || !mode.limits.heavy) { state.lastSkipped = "компьютер нужен владельцу: тяжёлая работа отложена"; return; }
      }
      state.lastSkipped = undefined; state.lastStartedAt = new Date(started).toISOString();
      await job.run();
      state.lastOk = true; state.lastError = undefined; state.retries = undefined; state.runs += 1;
    } catch (error) {
      state.lastOk = false; state.failures += 1; state.lastError = String(error instanceof Error ? error.message : error).slice(0, 500);
      const made = state.retries ?? 0;
      if (job.retry && made < job.retry.times && (job.retry.when?.(error) ?? true)) { repeatAt = this.now() + job.retry.everyMs; state.retries = made + 1; }
      else state.retries = undefined;
    } finally {
      if (state.lastStartedAt && Date.parse(state.lastStartedAt) >= started) state.lastFinishedAt = new Date(this.now()).toISOString();
      const regular = nextDue(job.cadence, started);
      if (!manual || !state.nextDueAt || repeatAt !== undefined) state.nextDueAt = new Date(Math.min(regular, repeatAt ?? regular)).toISOString();
      // Fast loops (seconds) are written when their result changes and at least once a minute, not every pass.
      const fast = "everyMs" in job.cadence && job.cadence.everyMs < 60_000;
      const unchanged = state.lastOk === true && previousOk === true;
      const written = this.persistedAt.get(job.id) ?? 0;
      if (fast && unchanged && !manual && this.now() - written < 60_000) return;
      this.persistedAt.set(job.id, this.now());
      await this.deps.store.updateState<Record<string, ScheduleState>>("schedules", {}, saved => ({ ...saved, [job.id]: state }));
    }
  }

  list() {
    return {
      clock: "workshop-scheduler",
      jobs: [...this.jobs.values()].map(job => ({ id: job.id, title: job.title, owner: job.owner, cadence: cadenceLabel(job.cadence), class: job.class, note: job.note, running: this.running.has(job.id), ...(this.state[job.id] ?? { runs: 0, failures: 0 }) })),
      sources: [...this.sources.values()]
    };
  }
}
