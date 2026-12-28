import type { ExecutorTier, FailureClass } from "./types";
import { appendUsageSamples, usageTrend, type UsageSample } from "./usage-monitor";

/**
 * What SnarkRoute knows about each executor's login and subscription quota,
 * with the source and time of every fact. Remaining quota is never invented:
 * without a provider report it stays "unknown", and old reports go stale.
 */

export type AuthState = "ok" | "not_logged_in" | "not_subscription" | "not_installed" | "unknown";
export type QuotaState = "unknown" | "reported" | "exhausted" | "rate_limited";

/** One of the plan's usage windows (5-hour session, week), as the provider reported it. */
export type QuotaWindow = { id: string; label: string; usedPercent: number; resetsAt?: string; observedAt?: string };

/** New windows replace old ones by id; a window a report did not mention keeps its last value and time. */
export function mergeQuotaWindows(previous: QuotaWindow[] | undefined, next: Array<Omit<QuotaWindow, "observedAt">> | undefined, at: string): QuotaWindow[] | undefined {
  if (!next?.length) return previous;
  const merged = new Map((previous ?? []).map(window => [window.id, window]));
  for (const window of next) merged.set(window.id, { ...window, observedAt: at });
  return [...merged.values()].sort((a, b) => windowOrder(a.id) - windowOrder(b.id));
}
function windowOrder(id: string): number { return id === "five_hour" ? 0 : id === "week" ? 1 : 2; }

export type ExecutorLedgerEntry = {
  executorId: string;
  auth: { state: AuthState; detail?: string; checkedAt?: string; source?: string };
  quota: { state: QuotaState; usedPercent?: number; resetsAt?: string; source?: string; observedAt?: string; detail?: string; simulated?: boolean; windows?: QuotaWindow[] };
  usageHistory?: UsageSample[];
  nextAttemptAt?: string;
  lastFailure?: { class: FailureClass; at: string; message: string; simulated?: boolean };
  /** Refusals for frequency in a row without a named end: each next pause is twice as long, up to an hour. */
  rateStreak?: number;
  /** Limits the provider counts per model (free Gemini): one closed model never closes its neighbour. */
  modelLimits?: Record<string, { until: string; reason: string }>;
  lastSuccessAt?: string;
  lastVerifiedAt?: string;
  day: string;
  runsToday: number;
  /** Everything SnarkRoute itself sent to this executor today (delegated runs and chat turns). */
  measured?: { day: string; delegatedRuns: number; chatTurns: number; inputTokens: number; outputTokens: number; lastAt?: string };
};

/**
 * What a ledger entry does and does not know. Provider reports (Codex session
 * windows, Claude rate-limit events) are plan-wide and include use outside
 * SnarkRoute; SnarkRoute's own counts cover only what went through it.
 */
export type LedgerCoverage = {
  measuredBySnarkRoute: { day: string; delegatedRuns: number; chatTurns: number; inputTokens: number; outputTokens: number; lastAt?: string; scope: string };
  providerReport: { state: QuotaState; usedPercent?: number; resetsAt?: string; source?: string; observedAt?: string; stale: boolean; scope: string } | null;
  externalUsage: { observed: false; note: string };
  ourLimits: { concurrent: number; sharedSubscriptionConcurrent: number; dailyRuns: number | null; activeRuns: number };
};

export type LedgerLimits = {
  maxConcurrentSubscriptionRuns: number;
  maxConcurrentPerExecutor: Record<string, number>;
  dailyRunsPerExecutor: Record<string, number>;
  /** Owner's ceiling on actual subscription plan usage, independently for five_hour and week. */
  subscriptionUsageCapPercent?: Partial<Record<"codex" | "claude", number | { five_hour: number; week: number }>>;
  localFallbackEnabled?: boolean;
  /** Owner switch for free and paid cloud executors (OpenCode, API models of the catalog); absent means on. */
  cloudExecutorsEnabled?: boolean;
  preferLocalInFreeSchedule?: boolean;
  automationPolicyRevision?: number;
  dailyTasksPerAgent: number;
  /** Subscription families the owner switched off for automatic use («claude», «codex»), with when and why. */
  ownerPaused?: Record<string, { since: string; note?: string }>;
};

export type AutomationPolicyUpdate = {
  subscriptions?: Partial<Record<"codex" | "claude", { enabled?: boolean; fiveHourPercent?: number; weeklyPercent?: number }>>;
  localFallbackEnabled?: boolean;
  preferLocalInFreeSchedule?: boolean;
  /** Owner switch for free/paid cloud executors (OpenCode, API models of the catalog); absent means on. */
  cloudExecutorsEnabled?: boolean;
};

/** Executors of one subscription: Claude Code and Buzha-on-Claude share the Claude plan, and so on. */
export function subscriptionFamily(executorId: string): "claude" | "codex" | undefined {
  return /claude/i.test(executorId) ? "claude" : /codex/i.test(executorId) || executorId === "freehand_cli" ? "codex" : undefined;
}

export const DEFAULT_LEDGER_LIMITS: LedgerLimits = {
  maxConcurrentSubscriptionRuns: 2,
  maxConcurrentPerExecutor: { codex_cli: 1, claude_code: 1, local_route: 1 },
  dailyRunsPerExecutor: {},
  subscriptionUsageCapPercent: { codex: { five_hour: 70, week: 70 }, claude: { five_hour: 50, week: 50 } },
  localFallbackEnabled: true,
  preferLocalInFreeSchedule: true,
  dailyTasksPerAgent: 30
};

export type Availability = { usable: boolean; reason?: string; retryAt?: string; permanent?: boolean };

const QUOTA_STALE_MS = 30 * 60_000;
const UNKNOWN_RESET_BACKOFF_MS = 15 * 60_000;
const RATE_LIMIT_BACKOFF_MS = 2 * 60_000;
const NETWORK_BACKOFF_MS = 60_000;
/** `claude auth status` still says "logged in" after a 403, so a fresh probe alone must not retry it every minute. */
const AUTH_BACKOFF_MS = 15 * 60_000;

export class QuotaLedger {
  private policyWrites: Promise<unknown> = Promise.resolve();
  private stateWrites: Promise<void> = Promise.resolve();
  private entries = new Map<string, ExecutorLedgerEntry>();
  private active = new Map<string, number>();
  private externalActivity = new Map<string, () => number>();
  limits: LedgerLimits = structuredClone(DEFAULT_LEDGER_LIMITS);

  constructor(private readonly options: { persist?: (state: { entries: ExecutorLedgerEntry[]; limits: LedgerLimits }) => Promise<void>; now?: () => number; day?: (now: number) => string } = {}) {}

  private now(): number { return this.options.now?.() ?? Date.now(); }
  private today(): string { return this.options.day?.(this.now()) ?? moscowDay(this.now()); }

  restore(state: { entries?: ExecutorLedgerEntry[]; limits?: Partial<LedgerLimits> }): void {
    for (const entry of state.entries ?? []) this.entries.set(entry.executorId, entry);
    if (state.limits) this.limits = { ...this.limits, ...state.limits,
      dailyRunsPerExecutor: { ...this.limits.dailyRunsPerExecutor, ...state.limits.dailyRunsPerExecutor },
      subscriptionUsageCapPercent: { ...this.limits.subscriptionUsageCapPercent, ...state.limits.subscriptionUsageCapPercent } };
  }

  entry(executorId: string): ExecutorLedgerEntry {
    let entry = this.entries.get(executorId);
    if (!entry) {
      entry = { executorId, auth: { state: "unknown" }, quota: { state: "unknown" }, day: this.today(), runsToday: 0 };
      this.entries.set(executorId, entry);
    }
    if (entry.day !== this.today()) { entry.day = this.today(); entry.runsToday = 0; }
    return entry;
  }

  list(): ExecutorLedgerEntry[] { return [...this.entries.keys()].map(id => this.view(id)); }

  /** The entry as callers should read it: expired limits cleared, stale reports downgraded to unknown. */
  coverage(executorId: string, tier: ExecutorTier): LedgerCoverage {
    const view = this.view(executorId);
    const today = this.today();
    const measured = view.measured?.day === today ? view.measured : { day: today, delegatedRuns: 0, chatTurns: 0, inputTokens: 0, outputTokens: 0 };
    const raw = this.entry(executorId).quota;
    return {
      measuredBySnarkRoute: { ...measured, scope: "только запросы через SnarkRoute (поручения и чаты по подписке)" },
      providerReport: tier === "subscription" && raw.observedAt ? { state: raw.state, usedPercent: raw.usedPercent, resetsAt: raw.resetsAt, source: raw.source, observedAt: raw.observedAt,
        stale: view.quotaStale || view.quota.state === "unknown" && raw.state === "reported", scope: "сведения провайдера о всём тарифе, включая использование вне SnarkRoute" } : null,
      externalUsage: { observed: false, note: tier === "subscription"
        ? "Сессии Codex/Claude вне SnarkRoute (приложения, терминал) не наблюдаются; их расход виден только в отчёте провайдера и только на момент последнего запуска через SnarkRoute."
        : tier === "free" || tier === "paid"
          ? "Облачный исполнитель: лимиты провайдера видны только по его ответам (429, «лимит»); платный расход — в недельных лимитах «Деньги провайдеров»."
          : "Локальный исполнитель: внешнего расхода квоты нет." },
      ourLimits: { concurrent: this.limits.maxConcurrentPerExecutor[executorId] ?? 1, sharedSubscriptionConcurrent: this.limits.maxConcurrentSubscriptionRuns,
        dailyRuns: subscriptionFamily(executorId) && this.limits.subscriptionUsageCapPercent?.[subscriptionFamily(executorId)!] !== undefined ? null : (this.limits.dailyRunsPerExecutor[executorId] ?? null), activeRuns: this.activeRuns(executorId) }
    };
  }

  /** A run SnarkRoute itself made (counted whatever its outcome). */
  recordMeasuredRun(executorId: string, run: { kind: "delegated" | "chat"; inputTokens?: number; outputTokens?: number }): void {
    const entry = this.entry(executorId);
    const day = this.today();
    if (entry.measured?.day !== day) entry.measured = { day, delegatedRuns: 0, chatTurns: 0, inputTokens: 0, outputTokens: 0 };
    if (run.kind === "delegated") entry.measured.delegatedRuns += 1; else entry.measured.chatTurns += 1;
    entry.measured.inputTokens += Math.max(0, Math.round(run.inputTokens ?? 0));
    entry.measured.outputTokens += Math.max(0, Math.round(run.outputTokens ?? 0));
    entry.measured.lastAt = new Date(this.now()).toISOString();
    void this.save();
  }

  view(executorId: string): ExecutorLedgerEntry & { activeRuns: number; quotaStale: boolean } {
    const entry = this.entry(executorId);
    const now = this.now();
    if ((entry.quota.state === "exhausted" || entry.quota.state === "rate_limited") && entry.nextAttemptAt && Date.parse(entry.nextAttemptAt) <= now) {
      entry.quota = { state: "unknown", source: "expired-limit", observedAt: new Date(now).toISOString(), detail: `Предыдущее ограничение истекло ${entry.nextAttemptAt}`, ...(entry.quota.windows ? { windows: entry.quota.windows } : {}) };
      entry.nextAttemptAt = undefined;
    }
    const quotaStale = entry.quota.state === "reported" && Boolean(entry.quota.observedAt) && now - Date.parse(entry.quota.observedAt!) > QUOTA_STALE_MS;
    return { ...structuredClone(entry), ...(quotaStale ? { quota: { ...entry.quota, state: "unknown" as const, detail: `Данные устарели (получены ${entry.quota.observedAt})` } } : {}), activeRuns: this.activeRuns(executorId), quotaStale };
  }

  /** The model's own closed limit, while it lasts. */
  modelLimit(executorId: string, model: string): { until: string; reason: string } | undefined {
    const limit = this.entry(executorId).modelLimits?.[model];
    return limit && Date.parse(limit.until) > this.now() ? { ...limit } : undefined;
  }

  registerExternalActivity(executorId: string, count: () => number): void { this.externalActivity.set(executorId, count); }

  activeRuns(executorId: string): number {
    return (this.active.get(executorId) ?? 0) + (this.externalActivity.get(executorId)?.() ?? 0);
  }

  availability(executorId: string, tier: ExecutorTier): Availability {
    const policy = this.automationAllowance(executorId, tier);
    if (!policy.usable) return policy;
    const entry = this.view(executorId);
    const family = subscriptionFamily(executorId);
    if (entry.auth.state === "not_installed") return { usable: false, permanent: true, reason: `не установлен${entry.auth.detail ? `: ${entry.auth.detail}` : ""}` };
    if (entry.auth.state === "not_logged_in" || entry.auth.state === "not_subscription") return { usable: false, permanent: true, reason: `нет входа по подписке${entry.auth.detail ? `: ${entry.auth.detail}` : ""}` };
    if (entry.nextAttemptAt && Date.parse(entry.nextAttemptAt) > this.now()) {
      const label = entry.quota.state === "exhausted" ? "лимит подписки исчерпан" : entry.quota.state === "rate_limited" ? "временное ограничение частоты" : `пауза после ошибки (${entry.lastFailure?.class ?? "?"})`;
      return { usable: false, retryAt: entry.nextAttemptAt, reason: `${label} до ${entry.nextAttemptAt}${entry.quota.simulated || entry.lastFailure?.simulated ? " (симуляция)" : ""}` };
    }
    const perExecutor = this.limits.maxConcurrentPerExecutor[executorId] ?? 1;
    if (this.activeRuns(executorId) >= perExecutor) return { usable: false, reason: `занят: ${this.activeRuns(executorId)} из ${perExecutor} параллельных запусков` };
    if (tier === "subscription") {
      const total = [...new Set([...this.active.keys(), ...this.externalActivity.keys()])].filter(id => Boolean(subscriptionFamily(id))).reduce((sum, id) => sum + this.activeRuns(id), 0);
      if (total >= this.limits.maxConcurrentSubscriptionRuns) return { usable: false, reason: `общий лимит одновременных подписочных запусков: ${this.limits.maxConcurrentSubscriptionRuns}` };
      const daily = family && this.limits.subscriptionUsageCapPercent?.[family] !== undefined ? undefined : this.limits.dailyRunsPerExecutor[executorId];
      if (daily !== undefined && entry.runsToday >= daily) return { usable: false, retryAt: nextMoscowMidnight(this.now()), reason: `дневной лимит запусков SnarkRoute (${daily}) исчерпан` };
    }
    return { usable: true };
  }

  /**
   * D-28: may the owner's own dispatch use this executor now? The same ledger as availability(), without the switches
   * and reserves that exist to keep AUTOMATIC work off the owner's quota (owner pause, usage caps, stale-report gate).
   * Provider exhaustion, login, and concurrency still refuse, each with its own kind so the UI never mixes them up.
   */
  ownerAvailability(executorId: string, model?: string): Availability & { kind?: "auth" | "quota" | "busy" | "limit"; automation?: Availability; modelLimit?: boolean } {
    const entry = this.view(executorId);
    const family = subscriptionFamily(executorId);
    const automation = this.automationAllowance(executorId, family ? "subscription" : "free");
    if (entry.auth.state === "not_installed") return { usable: false, permanent: true, kind: "auth", reason: `не установлен${entry.auth.detail ? `: ${entry.auth.detail}` : ""}` };
    if (entry.auth.state === "not_logged_in" || entry.auth.state === "not_subscription") return { usable: false, permanent: true, kind: "auth", reason: `требуется вход по подписке${entry.auth.detail ? `: ${entry.auth.detail}` : ""}` };
    if (entry.nextAttemptAt && Date.parse(entry.nextAttemptAt) > this.now()) {
      const quota = entry.quota.state === "exhausted" || entry.quota.state === "rate_limited";
      const label = entry.quota.state === "exhausted" ? "квота исчерпана" : entry.quota.state === "rate_limited" ? "временное ограничение частоты" : `пауза после ошибки (${entry.lastFailure?.class ?? "?"})`;
      return { usable: false, kind: quota ? "quota" : "limit", retryAt: entry.nextAttemptAt, reason: `${label} до ${entry.nextAttemptAt}` };
    }
    const own = model ? this.modelLimit(executorId, model) : undefined;
    if (own) return { usable: false, kind: "quota", modelLimit: true, retryAt: own.until, reason: `лимит модели ${model} закрыт до ${own.until}; продолжу сама` };
    const exhausted = entry.quota.windows?.find(window => window.usedPercent >= 100 && (!window.resetsAt || Date.parse(window.resetsAt) > this.now()));
    if (exhausted) return { usable: false, kind: "quota", retryAt: exhausted.resetsAt, reason: `квота исчерпана (${exhausted.label})${exhausted.resetsAt ? ` до ${exhausted.resetsAt}` : ""}` };
    const perExecutor = this.limits.maxConcurrentPerExecutor[executorId] ?? 1;
    if (this.activeRuns(executorId) >= perExecutor) return { usable: false, kind: "busy", reason: `исполнитель занят: ${this.activeRuns(executorId)} из ${perExecutor} параллельных запусков` };
    if (family) {
      const total = [...new Set([...this.active.keys(), ...this.externalActivity.keys()])].filter(id => Boolean(subscriptionFamily(id))).reduce((sum, id) => sum + this.activeRuns(id), 0);
      if (total >= this.limits.maxConcurrentSubscriptionRuns) return { usable: false, kind: "busy", reason: `заняты все одновременные подписочные запуски (${this.limits.maxConcurrentSubscriptionRuns})` };
    }
    return { usable: true, automation };
  }

  /**
   * D-32: the judge the owner chose. Like his own dispatch it is not held by the usage caps, and a short review may run
   * beside a working executor. His switch «разрешить автоматическую работу», login and the provider's own limit still close it.
   */
  judgeAvailability(executorId: string): Availability {
    const family = subscriptionFamily(executorId), paused = family ? this.limits.ownerPaused?.[family] : undefined;
    if (paused) return this.automationAllowance(executorId, "subscription");
    const own = this.ownerAvailability(executorId);
    return own.usable || own.kind === "busy" ? { usable: true } : own;
  }

  /** Safe before each model round: excludes the queue's own concurrency counters. */
  automationAllowance(executorId: string, tier: ExecutorTier): Availability {
    if (tier === "local" && this.limits.localFallbackEnabled === false) return { usable: false, reason: "Локальное автоматическое исполнение выключено владельцем." };
    if ((tier === "free" || tier === "paid") && this.limits.cloudExecutorsEnabled === false) return { usable: false, reason: "Облачные исполнители (OpenCode, API-модели) выключены владельцем." };
    const family = tier === "subscription" ? subscriptionFamily(executorId) : undefined;
    const paused = family ? this.limits.ownerPaused?.[family] : undefined;
    if (paused) return { usable: false, permanent: false, reason: `подписка ${family === "claude" ? "Claude" : "Codex"} выключена владельцем для автоматической работы${paused.note ? ` (${paused.note})` : ""}` };
    if (family) {
      const cap = this.limits.subscriptionUsageCapPercent?.[family];
      if (cap !== undefined) {
        // All Codex-based executors share ONE plan. The canonical provider report
        // is codex_cli, not the individual buzha_codex/chat executor counters.
        const canonical = this.view(family === "codex" ? "codex_cli" : "claude_code");
        const windows = canonical.quota.windows ?? [];
        const required = ["five_hour", "week"] as const;
        const missing = required.filter(id => !windows.some(w => w.id === id && Number.isFinite(w.usedPercent)));
        if (missing.length) return { usable: false, reason: `Нет подтверждённых данных ${family === "codex" ? "Codex" : "Claude"} о квотах: ` + missing.join(", ") + ". Требуется обновить отчёт провайдера." };
        const stale = canonical.quotaStale || canonical.quota.state === "unknown" || required.some(id => { const w = windows.find(w => w.id === id)!; return !w.observedAt || this.now() - Date.parse(w.observedAt) > QUOTA_STALE_MS; });
        if (stale) return { usable: false, reason: "Отчёт о квотах подписки устарел. Нужна свежая проверка провайдера без расхода модельного шага." };
        const capFor = (id: "five_hour" | "week") => typeof cap === "number" ? cap : cap[id];
        const over = required.map(id => windows.find(w => w.id === id)!).filter(w => w.usedPercent >= capFor(w.id as "five_hour" | "week"));
        if (over.length) {
          const first = over[0];
          const next = first.resetsAt && Date.parse(first.resetsAt) > this.now() ? first.resetsAt : undefined;
          return { usable: false, ...(next ? { retryAt: next } : {}), reason: (family === "codex" ? "Codex" : "Claude") + ": достигнут резерв владельца (" + over.map(w => `${w.label}: расход ${w.usedPercent}%, разрешено ${capFor(w.id as "five_hour" | "week")}%`).join(", ") + ")." };
        }
      }
    }
    return { usable: true };
  }

  begin(executorId: string): () => void {
    const entry = this.entry(executorId);
    entry.runsToday += 1;
    this.active.set(executorId, (this.active.get(executorId) ?? 0) + 1);
    void this.save();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.active.set(executorId, Math.max(0, (this.active.get(executorId) ?? 1) - 1));
    };
  }

  recordAuth(executorId: string, state: AuthState, source: string, detail?: string): void {
    const entry = this.entry(executorId);
    entry.auth = { state, source, detail, checkedAt: new Date(this.now()).toISOString() };
    void this.save();
  }

  /** A provider-reported rate-limit window (e.g. Codex session file, Claude rate_limit_event). */
  recordQuotaReport(executorId: string, report: { usedPercent?: number; resetsAt?: string; exhausted?: boolean; source: string; detail?: string; windows?: Array<Omit<QuotaWindow, "observedAt">> }): void {
    const entry = this.entry(executorId);
    const at = new Date(this.now()).toISOString();
    const windows = mergeQuotaWindows(entry.quota.windows, report.windows, at);
    if (["codex_cli", "claude_code"].includes(executorId) && report.windows?.length) entry.usageHistory = appendUsageSamples(entry.usageHistory ?? [], report.windows.map(w => ({ ...w, observedAt: at })), this.now());
    if (report.exhausted) {
      entry.quota = { state: "exhausted", usedPercent: report.usedPercent, resetsAt: report.resetsAt, source: report.source, observedAt: at, detail: report.detail, ...(windows ? { windows } : {}) };
      entry.nextAttemptAt = report.resetsAt ?? new Date(this.now() + UNKNOWN_RESET_BACKOFF_MS).toISOString();
    } else {
      if (entry.quota.state === "exhausted" || entry.quota.state === "rate_limited") entry.nextAttemptAt = undefined;
      entry.quota = { state: "reported", usedPercent: report.usedPercent, resetsAt: report.resetsAt, source: report.source, observedAt: at, detail: report.detail, ...(windows ? { windows } : {}) };
    }
    void this.save();
  }

  recordSuccess(executorId: string, options: { verified?: boolean } = {}): void {
    const entry = this.entry(executorId);
    const at = new Date(this.now()).toISOString();
    entry.lastSuccessAt = at; entry.rateStreak = undefined;
    if (options.verified) entry.lastVerifiedAt = at;
    if (!["exhausted", "rate_limited"].includes(entry.quota.state)) entry.nextAttemptAt = undefined;
    if (entry.auth.state === "unknown") entry.auth = { state: "ok", source: "successful-run", checkedAt: at };
    void this.save();
  }

  recordFailure(executorId: string, failure: { class: FailureClass; message: string; resetsAt?: string; source: string; simulated?: boolean; model?: string }): void {
    const entry = this.entry(executorId);
    const now = this.now();
    const at = new Date(now).toISOString();
    entry.lastFailure = { class: failure.class, at, message: failure.message.slice(0, 500), simulated: failure.simulated };
    if (failure.model && failure.resetsAt && ["rate_limited", "quota_exhausted"].includes(failure.class)) {
      entry.modelLimits = { ...entry.modelLimits, [failure.model]: { until: failure.resetsAt, reason: failure.message.slice(0, 300) } };
    } else if (failure.class === "quota_exhausted") {
      entry.quota = { state: "exhausted", resetsAt: failure.resetsAt, source: failure.source, observedAt: at, detail: failure.message.slice(0, 300), simulated: failure.simulated, ...(entry.quota.windows ? { windows: entry.quota.windows } : {}) };
      entry.nextAttemptAt = failure.resetsAt ?? new Date(now + UNKNOWN_RESET_BACKOFF_MS).toISOString();
    } else if (failure.class === "rate_limited") {
      entry.quota = { state: "rate_limited", resetsAt: failure.resetsAt, source: failure.source, observedAt: at, detail: failure.message.slice(0, 300), simulated: failure.simulated, ...(entry.quota.windows ? { windows: entry.quota.windows } : {}) };
      entry.rateStreak = failure.resetsAt ? undefined : Math.min(6, (entry.rateStreak ?? 0) + 1);
      entry.nextAttemptAt = failure.resetsAt ?? new Date(now + Math.min(3_600_000, RATE_LIMIT_BACKOFF_MS * 2 ** ((entry.rateStreak ?? 1) - 1))).toISOString();
    } else if (failure.class === "auth") {
      entry.auth = { state: "not_logged_in", source: failure.source, detail: failure.message.slice(0, 300), checkedAt: at };
      entry.nextAttemptAt = new Date(now + AUTH_BACKOFF_MS).toISOString();
    } else if (failure.class === "network") {
      entry.nextAttemptAt = new Date(now + NETWORK_BACKOFF_MS).toISOString();
    }
    void this.save();
  }

  /** Clears a simulated limit (live tests must never leave a fake block behind). */
  correctTaskBudgetFailure(executorId: string): boolean {
    // Narrow upgrade repair for an internal task-budget stop, never a provider report.
    const entry = this.entry(executorId);
    if (!executorId.startsWith("buzha_") || !entry.quota.source?.startsWith("delegated run ") || !entry.lastFailure?.message.startsWith("Бюджет подписочных модельных шагов задачи исчерпан")) return false;
    entry.quota = { state: "unknown", source: "task-budget-correction", observedAt: new Date(this.now()).toISOString(), detail: "Исчерпался бюджет задачи; состояние провайдерской квоты неизвестно.", ...(entry.quota.windows ? { windows: entry.quota.windows } : {}) };
    entry.nextAttemptAt = undefined; entry.lastFailure = { ...entry.lastFailure, class: "budget" }; void this.save(); return true;
  }

  /** Clears a simulated limit (live tests must never leave a fake block behind). */
  clearSimulation(executorId: string): void {
    const entry = this.entry(executorId);
    if (entry.quota.simulated) { entry.quota = { state: "unknown" }; entry.nextAttemptAt = undefined; }
    if (entry.lastFailure?.simulated) { entry.lastFailure = undefined; entry.nextAttemptAt = undefined; }
    void this.save();
  }

  /** Switches a subscription family off (or back on) for every automatic executor that uses it. */
  async setOwnerPause(family: "claude" | "codex", paused: boolean, note?: string): Promise<void> {
    await this.setAutomationPolicy({ subscriptions: { [family]: { enabled: !paused } } }, note);
  }

  automationPolicy() {
    const family = (name: "codex" | "claude") => {
      const executor = name === "codex" ? "codex_cli" : "claude_code", entry = this.view(executor);
      const saved = this.limits.subscriptionUsageCapPercent?.[name];
      const caps = typeof saved === "number" ? { five_hour: saved, week: saved } : saved ?? { five_hour: 100, week: 100 };
      const window = (id: "five_hour" | "week") => {
        const report = entry.quota.windows?.find(w => w.id === id && Number.isFinite(w.usedPercent));
        return { limitPercent: caps[id], usedPercent: report?.usedPercent ?? null, remainingPercent: report ? Math.max(0, 100 - report.usedPercent) : null, resetsAt: report?.resetsAt ?? null, observedAt: report?.observedAt ?? null, source: entry.quota.source ?? null,
          stale: !report?.observedAt || this.now() - Date.parse(report.observedAt) > QUOTA_STALE_MS || Boolean(report.resetsAt && Date.parse(report.resetsAt) <= this.now()),
          trend: usageTrend(entry.quota.state === "unknown" || entry.quota.simulated ? undefined : report, entry.usageHistory ?? [], caps[id], this.now()) };
      };
      return { enabled: !this.limits.ownerPaused?.[name], fiveHourPercent: caps.five_hour, weeklyPercent: caps.week, windows: { five_hour: window("five_hour"), week: window("week") }, availability: this.availability(executor, "subscription") };
    };
    return { revision: this.limits.automationPolicyRevision ?? 0, subscriptions: { codex: family("codex"), claude: family("claude") }, localFallbackEnabled: this.limits.localFallbackEnabled !== false,
      preferLocalInFreeSchedule: this.limits.preferLocalInFreeSchedule !== false, cloudExecutorsEnabled: this.limits.cloudExecutorsEnabled !== false };
  }

  /** One canonical policy, partial edits serialized with persistence before acknowledgement. */
  setAutomationPolicy(update: AutomationPolicyUpdate, note?: string): Promise<void> {
    const operation = this.policyWrites.catch(() => undefined).then(async () => {
      for (const flag of [update.localFallbackEnabled, update.preferLocalInFreeSchedule, update.cloudExecutorsEnabled]) if (flag !== undefined && typeof flag !== "boolean") throw new Error("Переключатель должен быть true или false.");
      const previous = this.limits, next = structuredClone(previous);
      next.subscriptionUsageCapPercent = { ...previous.subscriptionUsageCapPercent };
      next.ownerPaused = { ...previous.ownerPaused };
      for (const name of ["codex", "claude"] as const) {
        const change = update.subscriptions?.[name]; if (!change) continue;
        if (change.enabled !== undefined && typeof change.enabled !== "boolean") throw new Error("enabled должен быть true или false.");
        const old = previous.subscriptionUsageCapPercent?.[name], caps = typeof old === "number" ? { five_hour: old, week: old } : old ?? { five_hour: 100, week: 100 };
        for (const value of [change.fiveHourPercent, change.weeklyPercent]) if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 100)) throw new Error("Лимит должен быть числом от 0 до 100%.");
        next.subscriptionUsageCapPercent[name] = { five_hour: change.fiveHourPercent ?? caps.five_hour, week: change.weeklyPercent ?? caps.week };
        if (change.enabled === true) delete next.ownerPaused[name];
        if (change.enabled === false) next.ownerPaused[name] = previous.ownerPaused?.[name] ?? { since: new Date(this.now()).toISOString(), ...(note?.trim() ? { note: note.trim().slice(0, 200) } : {}) };
      }
      if (update.localFallbackEnabled !== undefined) next.localFallbackEnabled = update.localFallbackEnabled;
      if (update.preferLocalInFreeSchedule !== undefined) next.preferLocalInFreeSchedule = update.preferLocalInFreeSchedule;
      if (update.cloudExecutorsEnabled !== undefined) next.cloudExecutorsEnabled = update.cloudExecutorsEnabled;
      next.automationPolicyRevision = (previous.automationPolicyRevision ?? 0) + 1;
      await this.persistState(next);
      this.limits = next;
    });
    this.policyWrites = operation;
    return operation;
  }

  private persistState(limits?: LedgerLimits): Promise<void> {
    const operation = this.stateWrites.catch(() => undefined).then(async () => {
      await this.options.persist?.(structuredClone({ entries: [...this.entries.values()], limits: limits ?? this.limits }));
    });
    this.stateWrites = operation;
    return operation;
  }

  private async save(): Promise<void> {
    await this.persistState().catch(() => undefined);
  }
}

export function moscowDay(now: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
}

function nextMoscowMidnight(now: number): string {
  // Moscow has no DST: UTC+3 all year.
  const shifted = new Date(now + 3 * 3_600_000);
  shifted.setUTCHours(24, 0, 0, 0);
  return new Date(shifted.getTime() - 3 * 3_600_000).toISOString();
}
