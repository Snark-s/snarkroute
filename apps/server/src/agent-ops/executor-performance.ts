import { failureText } from "./failure-text";
import type { AgentTask, Attempt, TaskEvent, TaskEvidence, TaskKind } from "./types";
import { sameObservation } from "./acceptor";
import type { RouteCandidate } from "./router";
import { inferTaskKind } from "./router";

/**
 * T05/T06 of the self-learning model selection goal: measured quality per
 * executor (Nemotron, Claude Opus, Astra Pro, …) and task kind, built only
 * from the existing task journal (attempts) and the task's own terminal
 * state, which only becomes "verified" after the Acceptor's independent
 * review (see acceptor.ts, types.ts TASK_STATE_LABELS). No parallel
 * registry: callers pass AgentOpsStore.loadTasks().
 */

export type ExecutorKindStats = {
  executorId: string;
  kind: TaskKind;
  attempts: number;
  /** The attempt's own output was the one an independent Acceptor review ultimately verified. */
  verifiedAttempts: number;
  /** The attempt itself failed, or was the task's last attempt and the task was never verified. */
  failedAttempts: number;
  /** Outcome not attributable to this attempt (e.g. superseded by a later, decisive attempt). */
  unknownAttempts: number;
  totalDurationMs: number;
  measuredDurations: number;
  failureClasses: Record<string, number>;
  models: Record<string, number>;
  totalInputTokens: number;
  totalOutputTokens: number;
  measuredTokenRuns: number;
  /** task.result.cost.tier (types.ts) of each deciding attempt: "local" runs never touch a subscription budget. */
  tiers: Record<"local" | "subscription", number>;
};

function emptyStats(executorId: string, kind: TaskKind): ExecutorKindStats {
  return { executorId, kind, attempts: 0, verifiedAttempts: 0, failedAttempts: 0, unknownAttempts: 0, totalDurationMs: 0, measuredDurations: 0, failureClasses: {}, models: {}, totalInputTokens: 0, totalOutputTokens: 0, measuredTokenRuns: 0, tiers: { local: 0, subscription: 0 } };
}

function attemptDurationMs(attempt: Attempt): number | undefined {
  if (!attempt.endedAt) return undefined;
  const ms = Date.parse(attempt.endedAt) - Date.parse(attempt.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

/**
 * The CLI executors (claude_code, codex_cli) report usage in camelCase (`inputTokens`/`outputTokens`),
 * while everything that goes through the Model Gateway "ai.text" node (local_route/Nemotron/Astra Pro
 * via NVIDIA NIM, buzha) reports the provider's own OpenAI-style snake_case usage block
 * (`prompt_tokens`/`completion_tokens`, see providers/nvidia-nim.ts). Reading only one convention would
 * silently show zero tokens for exactly the models (Nemotron, Astra Pro) point 6 of the goal asks about.
 */
function normalizedTokenUsage(usage: Record<string, number> | undefined): { input: number; output: number } | undefined {
  if (!usage) return undefined;
  const input = usage.inputTokens ?? usage.prompt_tokens ?? usage.promptTokens;
  const output = usage.outputTokens ?? usage.completion_tokens ?? usage.completionTokens;
  if (input === undefined && output === undefined) return undefined;
  return { input: input ?? 0, output: output ?? 0 };
}

/** Builds per (executor, task kind) stats straight from existing task records. */
export function summarizeExecutorPerformance(tasks: AgentTask[]): ExecutorKindStats[] {
  const byKey = new Map<string, ExecutorKindStats>();
  for (const task of tasks) {
    // A task still running or waiting has no independent verdict yet: its attempts are not evidence.
    if (task.state !== "verified" && task.state !== "failed" && task.state !== "cancelled") continue;
    const kind = inferTaskKind(task.spec);
    const lastIndex = task.attempts.length - 1;
    task.attempts.forEach((attempt, index) => {
      if (attempt.executor === "external") return; // not a measured model, a pre-import history entry
      const key = `${attempt.executor}::${kind}`;
      const stats = byKey.get(key) ?? emptyStats(attempt.executor, kind);
      stats.attempts += 1;
      if (attempt.model) stats.models[attempt.model] = (stats.models[attempt.model] ?? 0) + 1;
      if (attempt.failureClass) stats.failureClasses[attempt.failureClass] = (stats.failureClasses[attempt.failureClass] ?? 0) + 1;
      const duration = attemptDurationMs(attempt);
      if (duration !== undefined) { stats.totalDurationMs += duration; stats.measuredDurations += 1; }
      const isLast = index === lastIndex;
      if (isLast && task.state === "verified") stats.verifiedAttempts += 1;
      else if (attempt.outcome === "failed" || (isLast && task.state === "failed")) stats.failedAttempts += 1;
      else stats.unknownAttempts += 1;
      // task.result.usage is recorded once per task (the deciding attempt's own call), not per attempt.
      if (isLast) {
        const tokens = normalizedTokenUsage(task.result?.usage);
        if (tokens) { stats.totalInputTokens += tokens.input; stats.totalOutputTokens += tokens.output; stats.measuredTokenRuns += 1; }
        const tier = task.result?.cost?.tier;
        if (tier === "local" || tier === "subscription") stats.tiers[tier] += 1;
      }
      byKey.set(key, stats);
    });
  }
  return [...byKey.values()];
}

export type ExecutorPerformanceRow = {
  executorId: string;
  kind: TaskKind;
  attempts: number;
  verifiedRate?: number;
  failedRate?: number;
  avgDurationMinutes?: number;
  /** Too few verified/failed attempts to trust the rate (default threshold 3). */
  sampleTooSmall: boolean;
  /** Majority tier among this executor's deciding attempts for this kind; undefined if never recorded. */
  tier?: "local" | "subscription";
};

/** Point 6 of the goal: one table showing whether a cheap model (e.g. Nemotron) measures up to a costly one. */
export function executorPerformanceReport(tasks: AgentTask[], minSample = 3): ExecutorPerformanceRow[] {
  return summarizeExecutorPerformance(tasks)
    .map((stats): ExecutorPerformanceRow => ({
      executorId: stats.executorId,
      kind: stats.kind,
      attempts: stats.attempts,
      verifiedRate: stats.attempts ? stats.verifiedAttempts / stats.attempts : undefined,
      failedRate: stats.attempts ? stats.failedAttempts / stats.attempts : undefined,
      avgDurationMinutes: stats.measuredDurations ? stats.totalDurationMs / stats.measuredDurations / 60000 : undefined,
      sampleTooSmall: stats.attempts < minSample,
      tier: stats.tiers.local === 0 && stats.tiers.subscription === 0 ? undefined : stats.tiers.local >= stats.tiers.subscription ? "local" : "subscription"
    }))
    .sort((a, b) => a.kind.localeCompare(b.kind) || b.attempts - a.attempts);
}

export type ModelPerformanceRow = {
  modelId: string;
  kind: TaskKind;
  executorIds: string[];
  attempts: number;
  verifiedRate?: number;
  failedRate?: number;
  avgDurationMinutes?: number;
  /** Point 1 of the goal ("токены и фактические расходы"): summed from attempt.modelCalls, the same provenance
   * the Model Gateway already records for paid/metered calls. Undefined while no attempt in the bucket recorded
   * any — most local/subscription executors have no metered marginal cost, so this stays honestly absent rather
   * than showing a fabricated zero. */
  totalCostUsd?: number;
  totalTokens?: number;
  sampleTooSmall: boolean;
};

/**
 * Point 6 of the goal names models, not executors: "does Nemotron do as well as Opus". executorPerformanceReport
 * groups by attempt.executor (codex_cli/claude_code/local_route), which hides that one executor (e.g. local_route)
 * can run several different local models — the comparison the goal asks for would be averaged away. Same source
 * (existing task journal), grouped by attempt.model instead, falling back to the executor id when a particular
 * attempt did not record a model.
 */
export function modelPerformanceReport(tasks: AgentTask[], minSample = 3): ModelPerformanceRow[] {
  type ModelAcc = { modelId: string; kind: TaskKind; executorIds: Set<string>; attempts: number; verifiedAttempts: number; failedAttempts: number; totalDurationMs: number; measuredDurations: number; totalCostUsd: number; costSamples: number; totalTokens: number; tokenSamples: number };
  const byKey = new Map<string, ModelAcc>();
  for (const task of tasks) {
    if (task.state !== "verified" && task.state !== "failed" && task.state !== "cancelled") continue;
    const kind = inferTaskKind(task.spec);
    const lastIndex = task.attempts.length - 1;
    task.attempts.forEach((attempt, index) => {
      if (attempt.executor === "external") return;
      const modelId = attempt.model?.trim() || attempt.executor;
      const key = `${modelId}::${kind}`;
      const acc = byKey.get(key) ?? { modelId, kind, executorIds: new Set<string>(), attempts: 0, verifiedAttempts: 0, failedAttempts: 0, totalDurationMs: 0, measuredDurations: 0, totalCostUsd: 0, costSamples: 0, totalTokens: 0, tokenSamples: 0 };
      acc.executorIds.add(attempt.executor);
      acc.attempts += 1;
      const duration = attemptDurationMs(attempt);
      if (duration !== undefined) { acc.totalDurationMs += duration; acc.measuredDurations += 1; }
      for (const call of attempt.modelCalls ?? []) {
        if (typeof call.costUsd === "number" && Number.isFinite(call.costUsd)) { acc.totalCostUsd += call.costUsd; acc.costSamples += 1; }
        if (typeof call.tokens === "number" && Number.isFinite(call.tokens)) { acc.totalTokens += call.tokens; acc.tokenSamples += 1; }
      }
      const isLast = index === lastIndex;
      if (isLast && task.state === "verified") acc.verifiedAttempts += 1;
      else if (attempt.outcome === "failed" || (isLast && task.state === "failed")) acc.failedAttempts += 1;
      byKey.set(key, acc);
    });
  }
  return [...byKey.values()]
    .map((acc): ModelPerformanceRow => ({
      modelId: acc.modelId,
      kind: acc.kind,
      executorIds: [...acc.executorIds].sort(),
      attempts: acc.attempts,
      totalCostUsd: acc.costSamples ? acc.totalCostUsd : undefined,
      totalTokens: acc.tokenSamples ? acc.totalTokens : undefined,
      verifiedRate: acc.attempts ? acc.verifiedAttempts / acc.attempts : undefined,
      failedRate: acc.attempts ? acc.failedAttempts / acc.attempts : undefined,
      avgDurationMinutes: acc.measuredDurations ? acc.totalDurationMs / acc.measuredDurations / 60000 : undefined,
      sampleTooSmall: acc.attempts < minSample
    }))
    .sort((a, b) => a.kind.localeCompare(b.kind) || b.attempts - a.attempts);
}

/**
 * Point 6 of the goal ("предусмотреть отчётность"): turns modelPerformanceReport() into digest lines, so the
 * owner sees it in the existing morning digest (secretary/service.ts) instead of a new reporting channel.
 * Rows below the sample threshold are never shown as if they were a verdict — an empty result says so plainly,
 * which is the honest state until real attempts accumulate attempt.model (see T05/T06 answer.md).
 */
export function modelPerformanceLines(rows: ModelPerformanceRow[]): string[] {
  const ready = [...rows].filter(row => !row.sampleTooSmall).sort((a, b) => a.kind.localeCompare(b.kind) || (b.verifiedRate ?? 0) - (a.verifiedRate ?? 0));
  if (!ready.length) return ["Модели по измеренному качеству: пока недостаточно проверенных попыток (нужно ≥3 на пару модель/тип задачи)."];
  const lines = ready.slice(0, 8).map(row => `  • ${row.kind}: ${row.modelId} — принято ${Math.round((row.verifiedRate ?? 0) * 100)}% из ${row.attempts} попыток${row.avgDurationMinutes !== undefined ? `, ~${Math.round(row.avgDurationMinutes)} мин` : ""}${row.totalCostUsd !== undefined ? `, $${row.totalCostUsd.toFixed(2)}` : ""}${row.totalTokens !== undefined ? `, ${row.totalTokens} токенов` : ""}`);
  return ["Модели по измеренному качеству (самообучение выбора моделей):", ...lines];
}

export type ExecutorEconomyRow = {
  kind: TaskKind;
  localExecutorId: string;
  localVerifiedRate: number;
  localAttempts: number;
  subscriptionExecutorId: string;
  subscriptionVerifiedRate: number;
  subscriptionAttempts: number;
};

/**
 * Point 6 of the goal, literally: "какие задачи Nemotron выполняет не хуже Astra и Opus, и какую
 * экономию это даёт". executorPerformanceReport() already ranks executors by verified rate per
 * kind, but never compared a free local run against a subscription one directly — this does
 * exactly that, from the same rows (no new registry), using each row's own `tier` (derived from
 * the deciding attempt's task.result.cost.tier that tasks.ts already records). "Экономия" here is
 * the count of attempts that did not have to spend any subscription run while verifying at least
 * as often as the best subscription executor for that task kind.
 */
export function executorEconomyReport(rows: ExecutorPerformanceRow[], minSample = 3): ExecutorEconomyRow[] {
  const ready = rows.filter(row => !row.sampleTooSmall && row.tier && row.verifiedRate !== undefined && row.attempts >= minSample);
  const byKind = new Map<TaskKind, ExecutorPerformanceRow[]>();
  for (const row of ready) byKind.set(row.kind, [...(byKind.get(row.kind) ?? []), row]);
  const out: ExecutorEconomyRow[] = [];
  for (const [kind, kindRows] of byKind) {
    const bestLocal = kindRows.filter(row => row.tier === "local").sort((a, b) => (b.verifiedRate ?? 0) - (a.verifiedRate ?? 0))[0];
    const bestSubscription = kindRows.filter(row => row.tier === "subscription").sort((a, b) => (b.verifiedRate ?? 0) - (a.verifiedRate ?? 0))[0];
    if (!bestLocal || !bestSubscription) continue;
    if ((bestLocal.verifiedRate ?? 0) < (bestSubscription.verifiedRate ?? 0)) continue; // only report when local is genuinely not worse
    out.push({
      kind, localExecutorId: bestLocal.executorId, localVerifiedRate: bestLocal.verifiedRate ?? 0, localAttempts: bestLocal.attempts,
      subscriptionExecutorId: bestSubscription.executorId, subscriptionVerifiedRate: bestSubscription.verifiedRate ?? 0, subscriptionAttempts: bestSubscription.attempts
    });
  }
  return out.sort((a, b) => a.kind.localeCompare(b.kind));
}

/** Turns executorEconomyReport() rows into digest lines, the same way other reports in this module format for display. */
export function executorEconomyLines(rows: ExecutorEconomyRow[]): string[] {
  if (!rows.length) return [];
  const lines = rows.map(row => `  • ${row.kind}: ${row.localExecutorId} (локально, без подписки) принят в ${Math.round(row.localVerifiedRate * 100)}% из ${row.localAttempts} — не хуже ${row.subscriptionExecutorId} (подписка, ${Math.round(row.subscriptionVerifiedRate * 100)}% из ${row.subscriptionAttempts}); экономия — ${row.localAttempts} попыток без расхода подписки`);
  return ["Экономия от локальных моделей (не хуже подписки, измеренное качество):", ...lines];
}

export type MeasuredAcceptance = (executorId: string, kind: TaskKind) => { accepted: number; judged: number } | undefined;
/** Failures that say nothing about the work itself: the executor was closed, not wrong. */
const NOT_JUDGED = new Set(["quota_exhausted", "rate_limited", "auth", "network", "model_unavailable", "cancelled", "budget"]);
/** Accepted and refused results of each executor by kind of work, over the last 60 days, for the router. Tests are not work. */
export function measuredAcceptance(tasks: AgentTask[], now: number): MeasuredAcceptance {
  const fresh = tasks.filter(task => !isTestTask(task) && task.state !== "cancelled" && now - Date.parse(task.finishedAt ?? task.updatedAt) <= 60 * 86_400_000);
  const found = new Map(summarizeExecutorPerformance(fresh).map(row => {
    const closed = Object.entries(row.failureClasses).reduce((sum, [name, count]) => sum + (NOT_JUDGED.has(name) ? count : 0), 0);
    return [`${row.executorId}|${row.kind}`, { accepted: row.verifiedAttempts, judged: row.verifiedAttempts + Math.max(0, row.failedAttempts - closed) }] as const;
  }));
  return (executorId, kind) => found.get(`${executorId}|${kind}`);
}

export type EscalationAdvice = {
  kind: TaskKind;
  failingExecutorId: string;
  failingVerifiedRate?: number;
  strongerExecutorId?: string;
  strongerVerifiedRate?: number;
  reason: string;
};

/**
 * T05/T06 point 5: the task is already escalated to another executor by the existing ladder
 * (tasks.ts rotateStrategy, D-17) whenever an approach runs out of attempts — that mechanism is
 * not new. This only attaches *why* in terms of measured quality to the ladder step that already
 * happens, so the escalation can be judged against evidence instead of attempt counts alone. It
 * never chooses who runs next; rotateStrategy's own candidate list and tier rules still do that.
 */
export function escalationAdvice(stats: ExecutorKindStats[], kind: TaskKind, failingExecutorId: string, candidates: RouteCandidate[], minSample = 3): EscalationAdvice {
  const statByExecutor = new Map(stats.filter(row => row.kind === kind).map(row => [row.executorId, row]));
  const failingStats = statByExecutor.get(failingExecutorId);
  const failingVerifiedRate = failingStats && failingStats.attempts >= minSample ? failingStats.verifiedAttempts / failingStats.attempts : undefined;
  const ranked = candidates
    .filter(candidate => candidate.suitable && candidate.executorId !== failingExecutorId)
    .map(candidate => ({ executorId: candidate.executorId, stats: statByExecutor.get(candidate.executorId) }))
    .filter((entry): entry is { executorId: string; stats: ExecutorKindStats } => !!entry.stats && entry.stats.attempts >= minSample)
    .sort((a, b) => b.stats.verifiedAttempts / b.stats.attempts - a.stats.verifiedAttempts / a.stats.attempts);
  const strongest = ranked[0];
  if (!strongest) {
    return { kind, failingExecutorId, failingVerifiedRate, reason: "недостаточно измеренных данных по альтернативам; эскалация идёт по существующей лестнице способов без подсказки измеренного качества" };
  }
  const strongerVerifiedRate = strongest.stats.verifiedAttempts / strongest.stats.attempts;
  return {
    kind, failingExecutorId, failingVerifiedRate, strongerExecutorId: strongest.executorId, strongerVerifiedRate,
    reason: failingVerifiedRate !== undefined
      ? `по измеренным данным ${failingExecutorId} принят в ${Math.round(failingVerifiedRate * 100)}% попыток, ${strongest.executorId} — в ${Math.round(strongerVerifiedRate * 100)}%`
      : `по измеренным данным альтернативы ${strongest.executorId} принят в ${Math.round(strongerVerifiedRate * 100)}% попыток`
  };
}

export type ShadowRoutingRecommendation = {
  kind: TaskKind;
  actualExecutorId?: string;
  recommendedExecutorId?: string;
  agreesWithActual: boolean;
  reason: string;
};

/**
 * T06, shadow mode: a prediction only, never a selection. Reorders the
 * router's own suitable candidates by measured verified rate when every
 * compared candidate already has enough samples; otherwise it defers to the
 * router's own order (declared capabilities), so a cold start never invents
 * a preference from missing evidence. Callers log the result (e.g. as a task
 * event) and compare it with the real outcome later; nothing here changes
 * which candidate the dispatcher actually uses.
 */
export function shadowRoutingRecommendation(candidates: RouteCandidate[], stats: ExecutorKindStats[], kind: TaskKind, options: { minSample?: number; actualExecutorId?: string } = {}): ShadowRoutingRecommendation {
  const minSample = options.minSample ?? 3;
  const suitable = candidates.filter(candidate => candidate.suitable);
  if (!suitable.length) {
    return { kind, actualExecutorId: options.actualExecutorId, recommendedExecutorId: undefined, agreesWithActual: false, reason: "нет подходящих исполнителей" };
  }
  const statByExecutor = new Map(stats.filter(row => row.kind === kind).map(row => [row.executorId, row]));
  const withEvidence = suitable.filter(candidate => (statByExecutor.get(candidate.executorId)?.attempts ?? 0) >= minSample);
  if (withEvidence.length < 2) {
    const fallback = suitable[0].executorId;
    return { kind, actualExecutorId: options.actualExecutorId, recommendedExecutorId: fallback, agreesWithActual: options.actualExecutorId === undefined || options.actualExecutorId === fallback, reason: "недостаточно проверенных попыток; выбор по заявленным возможностям" };
  }
  const ranked = [...withEvidence].sort((a, b) => {
    const statsA = statByExecutor.get(a.executorId)!, statsB = statByExecutor.get(b.executorId)!;
    const rateA = statsA.verifiedAttempts / statsA.attempts, rateB = statsB.verifiedAttempts / statsB.attempts;
    if (rateA !== rateB) return rateB - rateA;
    return a.tier === b.tier ? 0 : a.tier === "local" ? -1 : 1;
  });
  const recommended = ranked[0].executorId;
  return {
    kind, actualExecutorId: options.actualExecutorId, recommendedExecutorId: recommended,
    agreesWithActual: options.actualExecutorId === undefined || options.actualExecutorId === recommended,
    reason: `по измеренной доле принятых попыток среди ${withEvidence.length} исполнителей с ≥${minSample} попытками`
  };
}

export type ShadowRoutingAccuracyRow = {
  kind: TaskKind;
  /** Shadow recommendation matched the dispatcher's real choice for this task's last attempt. */
  agreed: number;
  agreedVerified: number;
  /** Shadow recommended a different executor than the dispatcher's real choice. */
  disagreed: number;
  disagreedVerified: number;
};

/**
 * Compares the `shadow_routing` events already logged per task (tasks.ts, T05/T06) against the
 * task's own terminal, Acceptor-reviewed state. This is the point-4 input the goal asks for before
 * any automatic routing switch: if tasks where shadow disagreed verify no worse than tasks where it
 * agreed, the recommendation is trustworthy enough to consider; until then it stays observational.
 * Still a pure read of existing data (task state + its own event journal), no parallel registry.
 */
export function shadowRoutingAccuracyReport(tasks: AgentTask[], eventsByTaskId: Map<string, TaskEvent[]>): ShadowRoutingAccuracyRow[] {
  const byKind = new Map<TaskKind, ShadowRoutingAccuracyRow>();
  for (const task of tasks) {
    if (task.state !== "verified" && task.state !== "failed") continue;
    const shadowEvents = (eventsByTaskId.get(task.id) ?? []).filter(event => event.type === "shadow_routing_recommendation");
    if (!shadowEvents.length) continue;
    // The most recent attempt's prediction is the one in force when the task reached its final state.
    const last = shadowEvents[shadowEvents.length - 1];
    const kind = (last.data?.kind as TaskKind | undefined) ?? "text";
    const row = byKind.get(kind) ?? { kind, agreed: 0, agreedVerified: 0, disagreed: 0, disagreedVerified: 0 };
    const verified = task.state === "verified";
    if (last.data?.agreesWithActual) { row.agreed += 1; if (verified) row.agreedVerified += 1; }
    else { row.disagreed += 1; if (verified) row.disagreedVerified += 1; }
    byKind.set(kind, row);
  }
  return [...byKind.values()].sort((a, b) => a.kind.localeCompare(b.kind));
}

export type TaskProgress = {
  at: string;
  kind: "tool_result" | "model_result" | "work_saved" | "attempt_finished" | "criterion_confirmed" | "effect_confirmed" | "accepted";
};

/** Positive receipts distinguish observed work from a state change, heartbeat or active process. */
export function taskProgress(task: AgentTask): TaskProgress | undefined {
  let latest: TaskProgress | undefined;
  let lastTime = -Infinity;
  const note = (kind: TaskProgress["kind"], at: string | undefined) => {
    const time = Date.parse(at ?? "");
    if (at && time >= lastTime) {
      lastTime = time;
      latest = { at, kind };
    }
  };
  for (const attempt of task.attempts) {
    for (const call of attempt.toolCalls ?? []) if (call.ok) note("tool_result", call.at);
    for (const call of attempt.modelCalls ?? []) if (call.ok) note("model_result", call.at);
    if (attempt.changedFiles?.length) note("work_saved", attempt.endedAt);
    else if (attempt.outcome === "succeeded") note("attempt_finished", attempt.endedAt);
  }
  // Older manifests contain a full evidence copy on every reviewer poll.
  // An unchanged successful check is not a new result. A failure resets the comparison.
  const previous = new Map<string, TaskEvidence>();
  for (const evidence of task.evidence ?? []) {
    const key = JSON.stringify([evidence.criterionId, evidence.checkIndex]);
    const prior = previous.get(key);
    previous.set(key, evidence);
    if (evidence.independent && evidence.ok && (!prior || !sameObservation(prior, evidence))) {
      note("criterion_confirmed", evidence.observedAt);
    }
  }
  for (const effect of task.effects ?? []) if (effect.state === "confirmed") note("effect_confirmed", effect.confirmedAt ?? effect.checkedAt);
  if (task.state === "verified") note("accepted", task.finishedAt);
  return latest;
}

export const WORKSHOP_PERFORMANCE_PERIODS = { day: 1, week: 7, month: 30 } as const;
export type WorkshopPerformancePeriod = keyof typeof WORKSHOP_PERFORMANCE_PERIODS;

function taskCompletionTime(task: AgentTask): number {
  return Date.parse(task.finishedAt ?? task.attempts.at(-1)?.endedAt ?? "");
}

/** Runs that check the system itself: smoke tests, the local shell proof, test clients. Never the owner's work. */
export function isTestTask(task: Pick<AgentTask, "spec" | "agentId">): boolean {
  return /^(?:smoke-|local-workspace-proof:|acceptor-live-|factory-live-|live-[\w-]+-proof:|jabberwock-check-)|(?:^|[-_:])smoke(?:[-_:]|$)/i.test(task.spec.idempotencyKey ?? "") || /^mcp:.+-(?:test|smoke)$/i.test(task.agentId);
}
export const OLD_TEST_MS = 7 * 86_400_000;
export function isOldTest(task: AgentTask, now: number, olderThanMs = OLD_TEST_MS): boolean {
  return ["verified", "failed", "cancelled"].includes(task.state) && !task.archivedAt && isTestTask(task) && now - Date.parse(task.finishedAt ?? task.updatedAt) >= olderThanMs;
}

export function workshopPerformanceTasks(tasks: AgentTask[], period: WorkshopPerformancePeriod, now: number) {
  const from = now - WORKSHOP_PERFORMANCE_PERIODS[period] * 86_400_000;
  const terminal = tasks.filter(task => ["verified", "failed", "cancelled"].includes(task.state));
  const inPeriod = terminal.filter(task => taskCompletionTime(task) >= from && taskCompletionTime(task) <= now);
  return {
    from: new Date(from).toISOString(),
    to: new Date(now).toISOString(),
    undatedTasks: terminal.filter(task => !Number.isFinite(taskCompletionTime(task))).length,
    testTasks: inPeriod.filter(isTestTask).length,
    cancelledTasks: inPeriod.filter(task => task.state === "cancelled" && !isTestTask(task)).length,
    decided: inPeriod.filter(task => task.state !== "cancelled" && !isTestTask(task)),
  };
}

type FailureCause = "executor" | "routing" | "quota" | "resources" | "authorization" | "timeout" |
  "service_unavailable" | "input" | "verification" | "infrastructure" | "budget" | "dependency" | "turn_limit" | "no_attempt" | "unknown";

const FAILURE_CAUSE: Partial<Record<NonNullable<Attempt["failureClass"]>, FailureCause>> = {
  process: "executor", network: "infrastructure", quota_exhausted: "quota", rate_limited: "quota",
  auth: "authorization", timeout: "timeout", verification: "verification", model_unavailable: "service_unavailable",
  budget: "budget",
};

/** The task's own closing words, when no executor could have changed them. */
const DIAGNOSIS: Array<[RegExp, FailureCause]> = [
  [/^Предыдущий этап \S+ не принят/, "dependency"],
  [/^(?:Ни один исполнитель не может взять задачу|Это работа агента, а не владельца)/, "routing"],
  [/^Инструмент \S+ \d+ попытки подряд вернул один и тот же отказ/, "infrastructure"],
];
/** «Сбой процесса» only says that a run ended badly. The recorded error says why; anything unlisted keeps its class. */
const ERROR_TEXT: Array<[RegExp, FailureCause]> = [
  [/\b(?:ENOSPC|EACCES|EPERM|EIO|EBUSY)\b|Fastify has already been closed|Cannot find module|Браузерный транспорт не подтвердил/i, "infrastructure"],
  [/\b(?:INVALID_INPUT|WORKSPACE_NOT_FOUND|BAD_SPEC)\b/i, "input"],
  [/нет подходящих исполнителей|не найден подходящий исполнитель/i, "routing"],
  [/не хватает (?:RAM|VRAM|памяти)|out of memory/i, "resources"],
  [/model is at capacity|model is not available|did not return text|временно недоступен|ECONNREFUSED/i, "service_unavailable"],
  [/aborted due to timeout/i, "timeout"],
  [/acceptance was not established|could not produce a verifiable assessment/i, "verification"],
  // Before 19.11.2026 a Claude session stopped at --max-turns was recorded as this empty crash (fc822ce8).
  [/^Claude Code завершился с ошибкой \(код 1\)\.$|не завершила инструментальный цикл в пределах шагов|^Маршрут Jabberwock \S+ остановился: Step exhausted/, "turn_limit"],
];
const causeOfText = (text: string | undefined) => text ? ERROR_TEXT.find(([pattern]) => pattern.test(text))?.[1] : undefined;

export function failureCause(task: AgentTask): FailureCause {
  const attempt = task.attempts.at(-1);
  if (attempt?.resourceWait) return "resources";
  const closing = (task.reason ?? "").replace(/^Исчерпаны все способы \(\d+\) без принятого результата:\s*/, "");
  const stated = DIAGNOSIS.find(([pattern]) => pattern.test(closing))?.[1];
  if (stated) return stated;
  if (attempt?.failureClass && FAILURE_CAUSE[attempt.failureClass]) return attempt.failureClass === "process" || attempt.failureClass === "verification"
    ? causeOfText(attempt.error) ?? FAILURE_CAUSE[attempt.failureClass]! : FAILURE_CAUSE[attempt.failureClass]!;
  // giveUp() wraps the terminal diagnosis. A previous reviewer wait is not evidence of a
  // provider quota failure, and the task's own ceiling is independent of the provider.
  const diagnosis = closing;
  if (/^(?:Технический бюджет (?:задачи|подписочных шагов) исчерпан|Исчерпан автоматический потолок подписочных запусков цепочки)(?:[.:;,\s]|$)/.test(diagnosis)) return "budget";
  const review = task.reviews?.at(-1);
  if (review?.criteria.some(criterion => criterion.status === "missing" && criterion.criterionId !== "executor")) return "verification";
  // On the final approach the Acceptor passes its own verdict to giveUp (limited to 1500 characters).
  if (review && review.attempt === attempt?.n && (review.decision === "continue" || review.decision === "change_approach")
    && review.reason && diagnosis.startsWith(review.reason.slice(0, 1500) + ".")
    && review.criteria.some(c => c.status === "unverifiable" && c.criterionId !== "executor")) return "verification";
  // Old tasks may have no failureClass. Use explicit evidence only and keep the rest unknown.
  return causeOfText(attempt?.error || task.reason) ?? (attempt ? "unknown" : "no_attempt");
}

export type RecurringFailure = { cause: FailureCause; sample: string; attempts: number; tasks: number; firstAt: string; lastAt: string };
/** The same error across different tasks: a defect of the system or its environment, not of one task. */
export function recurringFailures(tasks: AgentTask[], minimum = 3): RecurringFailure[] {
  const groups = new Map<string, RecurringFailure & { ids: Set<string> }>();
  for (const task of tasks) {
    if (isTestTask(task)) continue;
    for (const attempt of task.attempts) {
      const at = attempt.endedAt ?? attempt.startedAt;
      if (attempt.outcome !== "failed" || !attempt.error || attempt.failureClass === "cancelled" || attempt.budgetContinued) continue;
      const key = failureText(attempt.error).slice(0, 160);
      const group = groups.get(key) ?? { cause: attempt.failureClass && attempt.failureClass !== "process" && attempt.failureClass !== "verification" && FAILURE_CAUSE[attempt.failureClass] || causeOfText(attempt.error) || "executor", sample: "", attempts: 0, tasks: 0, firstAt: at, lastAt: at, ids: new Set<string>() };
      group.attempts += 1; group.ids.add(task.id); group.tasks = group.ids.size;
      if (at < group.firstAt) group.firstAt = at;
      if (at >= group.lastAt) { group.lastAt = at; group.sample = attempt.error.replace(/\s+/g, " ").slice(0, 240); }
      group.sample ||= attempt.error.replace(/\s+/g, " ").slice(0, 240);
      groups.set(key, group);
    }
  }
  return [...groups.values()].filter(group => group.attempts >= minimum && group.tasks > 1).sort((a, b) => b.lastAt.slice(0, 10).localeCompare(a.lastAt.slice(0, 10)) || b.attempts - a.attempts)
    .slice(0, 12).map(({ ids: _ids, ...group }) => group);
}

function isPerformedAttempt(attempt: Attempt) {
  return attempt.executor !== "external" && !attempt.resourceWait;
}

function attemptCount(attempts: Attempt[]) {
  return attempts.filter(attempt => isPerformedAttempt(attempt) && !attempt.budgetContinued).length;
}

function summarizeFailureHistory(tasks: AgentTask[]) {
  const failures = tasks.filter(task => task.state === "failed");
  const byCause: Partial<Record<FailureCause, number>> = {};
  let testFailures = 0;
  let undatedFailures = 0;
  let failuresWithRetries = 0;
  let retries = 0;
  for (const task of failures) {
    if (!Number.isFinite(taskCompletionTime(task))) undatedFailures += 1;
    if (isTestTask(task)) {
      testFailures += 1;
      continue;
    }
    const cause = failureCause(task);
    byCause[cause] = (byCause[cause] ?? 0) + 1;
    const taskRetries = Math.max(0, attemptCount(task.attempts) - 1);
    if (taskRetries > 0) failuresWithRetries += 1;
    retries += taskRetries;
  }
  return { totalFailures: failures.length, testFailures, undatedFailures, failuresWithRetries, retries, byCause };
}

/** One vocabulary for the queue, which writes the kind of wait, and for old journals that have only the words. */
export function waitsForQuota(reason: string): boolean {
  return /квот|лимит подписки|временное ограничение частоты|дневной лимит запусков|резерв владельца|\bquota\b/i.test(reason.replace(/это не (?:утверждение о )?квот[аеы]\S*(?: провайдера)?/gi, ""));
}

function recordedWaiting(events: TaskEvent[] | undefined) {
  // A cut journal has no start. A missing start or finish is not a measurement.
  if (!events?.length || events[0]?.type !== "submitted") return undefined;
  const transitions = events.filter(event => typeof event.data?.state === "string");
  if (!["verified", "failed"].includes(String(transitions.at(-1)?.data?.state))) return undefined;
  let previous = Date.parse(events[0].at);
  if (!Number.isFinite(previous)) return undefined;
  for (const transition of transitions) {
    const at = Date.parse(transition.at);
    if (!Number.isFinite(at) || at < previous) return undefined;
    previous = at;
  }
  let ownerKnown = true;
  let ownerMinutes = 0;
  let quotaMinutes = 0;
  for (let i = 0; i < transitions.length - 1; i += 1) {
    const event = transitions[i]!;
    const minutes = (Date.parse(transitions[i + 1]!.at) - Date.parse(event.at)) / 60_000;
    if (!Number.isFinite(minutes) || minutes < 0) return undefined;
    if (event.data?.state === "blocked") {
      if (event.data.ownerReason) ownerMinutes += minutes;
      // Before 12.2026 a spent task budget was put before the owner without this mark.
      else if (event.type === "budget") ownerMinutes += minutes;
      else ownerKnown = false;
    }
    if (event.data?.state === "waiting_executor" && (event.data.waitKind ? event.data.waitKind === "quota" : waitsForQuota(event.message))) quotaMinutes += minutes;
  }
  return { ownerMinutes: ownerKnown ? ownerMinutes : undefined, quotaMinutes };
}

/** What the queue does by itself after a fault. Counted only when the work was then accepted without the owner stepping in. */
const RECOVERY_EVENTS = new Set(["restart", "retry", "fallback", "routing_retry", "routing_resource_fallback", "dependency_lost", "partial_continue", "effect_reconciled", "dispatch_reconciled"]);

function performanceSample(task: AgentTask, events: TaskEvent[] | undefined) {
  const performed = task.attempts.filter(isPerformedAttempt);
  const attempts = attemptCount(task.attempts);
  const workDurations = performed.map(attemptDurationMs);
  const workMinutes = workDurations.length && workDurations.every((duration): duration is number => duration !== undefined)
    ? workDurations.reduce((sum, duration) => sum + duration, 0) / 60_000 : undefined;
  const verified = task.state === "verified";
  const rejectedReviews = (task.reviews ?? []).filter(review => ["continue", "change_approach"].includes(review.decision));
  const returns = rejectedReviews.filter(review => review.criteria.some(criterion => criterion.criterionId !== "executor")).length;
  // The same fault again: the Acceptor's own signature, or the same error text of a failed run. A run is counted once.
  const crashed = new Set(performed.filter(attempt => attempt.outcome === "failed" && attempt.error && !attempt.budgetContinued).map(attempt => attempt.n));
  const failureSignatures = [...rejectedReviews.filter(review => review.failureSignature && !crashed.has(review.attempt)).map(review => `review ${review.failureSignature}`),
    ...performed.filter(attempt => crashed.has(attempt.n)).map(attempt => `error ${failureText(attempt.error!).slice(0, 160)}`)];
  const calls = verified ? task.attempts.flatMap(attempt => attempt.modelCalls ?? []) : [];
  const validPrice = (price: unknown): price is number => typeof price === "number" && Number.isFinite(price) && price >= 0;
  const incomplete = calls.some(call => (call.tier === "paid" || call.costUsd !== undefined) && !validPrice(call.costUsd));
  const costs = incomplete ? [] : calls.map(call => call.costUsd).filter(validPrice);
  // Local, free and subscription work is known to cost nothing extra; without any receipt the price stays unknown.
  const unpaid = verified && !incomplete && !costs.length && !!task.result && ["local", "free", "subscription"].includes(task.result.cost?.tier) && calls.every(call => call.tier !== "paid");
  const ownerAt = [
    ...(task.ownerDecisions ?? []).map(item => item.at),
    ...(task.ownerReviewHistory ?? []).map(item => item.at),
    ...(task.budgetHistory ?? []).map(item => item.at),
    ...(task.contract?.amendments ?? []).filter(item => item.by === "owner").map(item => item.at),
    // The first sending of a prepared task is its ordinary start; each next one is the owner stepping in again.
    ...(task.handoff?.dispatches ?? []).filter(item => item.by === "owner").slice(1).map(item => item.requestedAt),
    ...(events ?? []).filter(event => event.data?.by === "owner" && (event.type === "pause_requested" || event.type === "recheck" || event.data.action)).map(event => event.at),
  ].sort();
  const lastOwner = ownerAt.at(-1) ?? "";
  const recoveries = verified ? (events ?? []).filter(event => RECOVERY_EVENTS.has(event.type) && event.at > lastOwner).length : 0;
  return {
    verified, attempts, workMinutes, returns, retries: Math.max(0, attempts - 1),
    firstAttemptSuccess: attempts > 0 ? verified && attempts === 1 && returns === 0 : undefined,
    resourceMinutes: task.waiting?.resourceMinutes, waits: recordedWaiting(events),
    acceptedCostUsd: costs.length ? costs.reduce((sum, cost) => sum + cost, 0) : unpaid ? 0 : undefined, unpaid,
    ownerInterventions: ownerAt.length,
    recoveries,
    repeatedFailures: failureSignatures.length - new Set(failureSignatures).size,
  };
}

function numericSummary(values: Array<number | undefined>) {
  const measured = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const total = measured.reduce((sum, value) => sum + value, 0);
  return { total, samples: measured.length, average: measured.length ? total / measured.length : undefined };
}

function workshopOutcomeSummary(rows: ReturnType<typeof performanceSample>[]) {
  const verified = rows.filter(row => row.verified).length;
  const first = rows.filter(row => row.firstAttemptSuccess !== undefined);
  const work = numericSummary(rows.map(row => row.workMinutes));
  const resources = numericSummary(rows.map(row => row.resourceMinutes));
  const quota = numericSummary(rows.map(row => row.waits?.quotaMinutes));
  const owner = numericSummary(rows.map(row => row.waits?.ownerMinutes));
  const cost = numericSummary(rows.map(row => row.acceptedCostUsd));
  return {
    tasks: rows.length, verified, failed: rows.length - verified, successRate: rows.length ? verified / rows.length : undefined,
    firstAttemptSuccessRate: first.length ? first.filter(row => row.firstAttemptSuccess).length / first.length : undefined,
    firstAttemptSamples: first.length,
    attempts: rows.reduce((n, row) => n + row.attempts, 0), retries: rows.reduce((n, row) => n + row.retries, 0),
    acceptanceReturns: rows.reduce((n, row) => n + row.returns, 0),
    averageWorkMinutes: work.average, workSamples: work.samples,
    averageResourceWaitMinutes: resources.average, resourceWaitSamples: resources.samples,
    averageQuotaWaitMinutes: quota.average, quotaWaitSamples: quota.samples,
    averageOwnerWaitMinutes: owner.average, ownerWaitSamples: owner.samples,
    acceptedCostUsd: cost.samples ? cost.total : undefined, acceptedCostSamples: cost.samples, acceptedUnpaid: rows.filter(row => row.unpaid).length,
    ownerInterventions: rows.reduce((n, row) => n + row.ownerInterventions, 0),
    observedAutomaticRecoveries: rows.reduce((n, row) => n + row.recoveries, 0), recoveredTasks: rows.filter(row => row.recoveries > 0).length,
    repeatedFailures: rows.reduce((n, row) => n + row.repeatedFailures, 0),
  };
}

/** Terminal task report. Dimensions refer to a task's deciding attempt rather than crediting each retry with a task. */
export function workshopPerformanceReport(tasks: AgentTask[], options: {
  period: WorkshopPerformancePeriod; now: number;
  eventsByTaskId?: Map<string, TaskEvent[]>; projectFor?: (task: AgentTask) => string | undefined;
}) {
  const { decided, ...coverage } = workshopPerformanceTasks(tasks, options.period, options.now);
  const failureCauses: Partial<Record<FailureCause, number>> = {};
  const rows = decided.map(task => {
    if (task.state === "failed") {
      const cause = failureCause(task);
      failureCauses[cause] = (failureCauses[cause] ?? 0) + 1;
    }
    const attempt = task.attempts.filter(isPerformedAttempt).at(-1);
    return {
      executor: attempt?.executor, model: attempt?.model, kind: inferTaskKind(task.spec), project: options.projectFor?.(task),
      metrics: performanceSample(task, options.eventsByTaskId?.get(task.id)),
    };
  });
  const by = (field: "executor" | "model" | "kind" | "project") => {
    const groups = new Map<string | undefined, ReturnType<typeof performanceSample>[]>();
    for (const row of rows) {
      const key = row[field];
      const members = groups.get(key) ?? [];
      members.push(row.metrics);
      groups.set(key, members);
    }
    return [...groups].map(([key, samples]) => ({ key, stats: workshopOutcomeSummary(samples) }))
      .sort((a, b) => b.stats.tasks - a.stats.tasks || (a.key ?? "").localeCompare(b.key ?? ""));
  };
  return {
    period: options.period, ...coverage, overall: workshopOutcomeSummary(rows.map(row => row.metrics)), failureCauses,
    failureHistory: summarizeFailureHistory(tasks), recurring: recurringFailures(tasks), oldTests: tasks.filter(task => isOldTest(task, options.now)).length,
    byExecutor: by("executor"), byModel: by("model"), byKind: by("kind"), byProject: by("project"),
  };
}