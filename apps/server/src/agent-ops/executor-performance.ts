import type { AgentTask, Attempt, TaskEvent, TaskKind } from "./types";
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
