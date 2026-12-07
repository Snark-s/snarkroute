import type { AgentTask, Attempt, TaskKind } from "./types";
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
};

function emptyStats(executorId: string, kind: TaskKind): ExecutorKindStats {
  return { executorId, kind, attempts: 0, verifiedAttempts: 0, failedAttempts: 0, unknownAttempts: 0, totalDurationMs: 0, measuredDurations: 0, failureClasses: {}, models: {}, totalInputTokens: 0, totalOutputTokens: 0, measuredTokenRuns: 0 };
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
      sampleTooSmall: stats.attempts < minSample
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
