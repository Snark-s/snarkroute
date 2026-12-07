import type { AgentTask, Attempt } from "../agent-ops/types";
import { inferTaskKind } from "../agent-ops/router";

/**
 * Measured model outcomes, projected from the existing agent-ops task base.
 *
 * This module deliberately owns no storage and no model catalog: it reads the
 * tasks, attempts and Acceptor reviews that SnarkRoute already persists, so the
 * statistics cannot drift from the execution journal. A task is attributed to
 * the model of its last attempt (the model that actually delivered the result);
 * every attempt is also counted against its own model, which keeps the failures
 * of a cheaper model visible after an escalation to a stronger one.
 *
 * Shadow mode only: `shadowModelRecommendation` returns an advisory prediction.
 * Nothing here changes routing or execution.
 */

export type ModelTaskOutcome = {
  taskId: string;
  taskType: string;
  model: string;
  provider?: string;
  executor: string;
  verified: boolean;
  attempts: number;
  escalated: boolean;
  durationMs: number;
  tokens: number;
  providerCostUsd: number;
  failureClasses: string[];
};

export type ModelAttemptOutcome = {
  taskId: string;
  taskType: string;
  model: string;
  provider?: string;
  executor: string;
  ok: boolean;
  failureClass?: string;
  durationMs: number;
};

export type ModelOutcomeStats = {
  model: string;
  providers: string[];
  executors: string[];
  tasks: number;
  verified: number;
  successRate: number;
  attempts: number;
  failedAttempts: number;
  failureRate: number;
  avgAttempts: number;
  escalatedTasks: number;
  avgDurationMs: number;
  totalTokens: number;
  totalProviderCostUsd: number;
  avgProviderCostUsd: number;
  failureClasses: Record<string, number>;
};

export type TaskTypeOutcomeStats = {
  taskType: string;
  tasks: number;
  models: ModelOutcomeStats[];
};

export type ModelOutcomeReport = {
  generatedAt: string;
  tasks: number;
  taskTypes: TaskTypeOutcomeStats[];
};

export type ShadowModelRecommendation = {
  taskType: string;
  model: string;
  expectedSuccessRate: number;
  expectedCostUsd: number;
  expectedDurationMs: number;
  samples: number;
  reason: string;
};

export type ShadowActualOutcome = {
  taskType: string;
  model: string;
  verified: boolean;
};

export type ShadowComparison = {
  taskType: string;
  recommendedModel: string;
  productionModel: string;
  agreed: boolean;
  predictedSuccessRate: number;
  expectedVerified: boolean;
  actualVerified: boolean;
  predictionMatched: boolean;
};

export type ShadowRecommendationOptions = {
  /** A model needs at least this many attributed tasks before it may be recommended. */
  minSamples?: number;
  /** Models above this measured average provider cost are not recommended. */
  maxCostUsd?: number;
};

const DEFAULT_MIN_SAMPLES = 3;

/** One sample per finished task, attributed to the model of its last attempt. */
export function modelTaskOutcomes(tasks: AgentTask[]): ModelTaskOutcome[] {
  return tasks.flatMap((task) => {
    const attempts = task.attempts ?? [];
    const last = attempts[attempts.length - 1];
    const model = modelOf(task, last);
    if (!model) return [];
    const models = new Set(attempts.map((attempt) => modelOf(task, attempt)).filter(Boolean));
    const durationMs = attempts.reduce((sum, attempt) => sum + attemptDurationMs(attempt), 0)
      || taskDurationMs(task);
    return [{
      taskId: task.id,
      taskType: inferTaskKind(task.spec),
      model,
      provider: last?.provider,
      executor: last?.executor ?? task.executor ?? task.result?.executor ?? "unknown",
      verified: task.state === "verified",
      attempts: Math.max(attempts.length, 1),
      escalated: models.size > 1,
      durationMs,
      tokens: tokensFromUsage(task.result?.usage),
      providerCostUsd: finiteNumber(task.result?.cost?.providerCost) ?? 0,
      failureClasses: failureClasses(attempts)
    }];
  });
}

/** One sample per attempt, so a cheaper model's failures survive an escalation. */
export function modelAttemptOutcomes(tasks: AgentTask[]): ModelAttemptOutcome[] {
  return tasks.flatMap((task) => (task.attempts ?? []).flatMap((attempt) => {
    const model = modelOf(task, attempt);
    if (!model) return [];
    return [{
      taskId: task.id,
      taskType: inferTaskKind(task.spec),
      model,
      provider: attempt.provider,
      executor: attempt.executor,
      ok: attempt.outcome === "succeeded",
      failureClass: attempt.failureClass ?? (attempt.outcome === "failed" ? "failed" : undefined),
      durationMs: attemptDurationMs(attempt)
    }];
  }));
}

export function buildModelOutcomeReport(tasks: AgentTask[], options: { now?: Date } = {}): ModelOutcomeReport {
  const samples = modelTaskOutcomes(tasks);
  const attempts = modelAttemptOutcomes(tasks);
  const byType = new Map<string, ModelTaskOutcome[]>();
  for (const sample of samples) {
    byType.set(sample.taskType, [...(byType.get(sample.taskType) ?? []), sample]);
  }
  const taskTypes = [...byType.entries()]
    .map(([taskType, typeSamples]) => ({
      taskType,
      tasks: typeSamples.length,
      models: modelStats(typeSamples, attempts.filter((attempt) => attempt.taskType === taskType))
    }))
    .sort((left, right) => right.tasks - left.tasks || left.taskType.localeCompare(right.taskType));
  return {
    generatedAt: (options.now ?? new Date()).toISOString(),
    tasks: samples.length,
    taskTypes
  };
}

/**
 * Advisory shadow prediction: the measured best model for a task type. It is
 * never consulted by production routing; a caller records it next to the real
 * outcome and compares the two.
 */
export function shadowModelRecommendation(
  report: ModelOutcomeReport,
  taskType: string,
  options: ShadowRecommendationOptions = {}
): ShadowModelRecommendation | undefined {
  const type = report.taskTypes.find((entry) => entry.taskType === taskType);
  if (!type) return undefined;
  const minSamples = Math.max(1, Math.trunc(options.minSamples ?? DEFAULT_MIN_SAMPLES));
  const eligible = type.models.filter((model) =>
    model.tasks >= minSamples
    && (options.maxCostUsd === undefined || model.avgProviderCostUsd <= options.maxCostUsd)
  );
  if (!eligible.length) return undefined;
  const best = [...eligible].sort((left, right) =>
    right.successRate - left.successRate
    || left.avgProviderCostUsd - right.avgProviderCostUsd
    || left.avgDurationMs - right.avgDurationMs
    || left.model.localeCompare(right.model)
  )[0];
  return {
    taskType,
    model: best.model,
    expectedSuccessRate: best.successRate,
    expectedCostUsd: best.avgProviderCostUsd,
    expectedDurationMs: best.avgDurationMs,
    samples: best.tasks,
    reason: `measured ${best.verified}/${best.tasks} verified tasks, avg $${best.avgProviderCostUsd.toFixed(4)}, avg ${Math.round(best.avgDurationMs)} ms`
  };
}

/** Compares a recorded shadow prediction with the actual independent result. */
export function compareShadowRecommendation(
  recommendation: ShadowModelRecommendation,
  actual: ShadowActualOutcome
): ShadowComparison {
  const expectedVerified = recommendation.expectedSuccessRate >= 0.5;
  return {
    taskType: actual.taskType,
    recommendedModel: recommendation.model,
    productionModel: actual.model,
    agreed: recommendation.model === actual.model,
    predictedSuccessRate: recommendation.expectedSuccessRate,
    expectedVerified,
    actualVerified: actual.verified,
    predictionMatched: expectedVerified === actual.verified
  };
}

function modelStats(samples: ModelTaskOutcome[], attempts: ModelAttemptOutcome[]): ModelOutcomeStats[] {
  const byModel = new Map<string, ModelTaskOutcome[]>();
  for (const sample of samples) {
    byModel.set(sample.model, [...(byModel.get(sample.model) ?? []), sample]);
  }
  // A cheaper model that only ever failed before an escalation has attempts but
  // no delivered tasks; keep it in the report so its failures stay visible.
  for (const attempt of attempts) {
    if (!byModel.has(attempt.model)) byModel.set(attempt.model, []);
  }
  return [...byModel.entries()]
    .map(([model, modelSamples]) => {
      const modelAttempts = attempts.filter((attempt) => attempt.model === model);
      const verified = modelSamples.filter((sample) => sample.verified).length;
      const failedAttempts = modelAttempts.filter((attempt) => !attempt.ok).length;
      const totalProviderCostUsd = round(sum(modelSamples, (sample) => sample.providerCostUsd));
      return {
        model,
        providers: unique([...modelSamples.map((sample) => sample.provider), ...modelAttempts.map((attempt) => attempt.provider)]),
        executors: unique([...modelSamples.map((sample) => sample.executor), ...modelAttempts.map((attempt) => attempt.executor)]),
        tasks: modelSamples.length,
        verified,
        successRate: ratio(verified, modelSamples.length),
        attempts: modelAttempts.length,
        failedAttempts,
        failureRate: ratio(failedAttempts, modelAttempts.length),
        avgAttempts: modelSamples.length ? round(sum(modelSamples, (sample) => sample.attempts) / modelSamples.length) : 0,
        escalatedTasks: modelSamples.filter((sample) => sample.escalated).length,
        avgDurationMs: modelSamples.length ? Math.round(sum(modelSamples, (sample) => sample.durationMs) / modelSamples.length) : 0,
        totalTokens: Math.round(sum(modelSamples, (sample) => sample.tokens)),
        totalProviderCostUsd,
        avgProviderCostUsd: modelSamples.length ? round(totalProviderCostUsd / modelSamples.length) : 0,
        failureClasses: countBy(modelAttempts.flatMap((attempt) => attempt.failureClass ? [attempt.failureClass] : []))
      };
    })
    .sort((left, right) => right.tasks - left.tasks || right.attempts - left.attempts || left.model.localeCompare(right.model));
}

function modelOf(task: AgentTask, attempt?: Attempt): string | undefined {
  const value = attempt?.model ?? task.result?.model ?? attempt?.executor ?? task.executor;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function failureClasses(attempts: Attempt[]): string[] {
  return attempts.flatMap((attempt) => {
    const failureClass = attempt.failureClass ?? (attempt.outcome === "failed" ? "failed" : undefined);
    return failureClass ? [failureClass] : [];
  });
}

function attemptDurationMs(attempt: Attempt): number {
  const started = Date.parse(attempt.startedAt);
  const ended = Date.parse(attempt.endedAt ?? "");
  return Number.isFinite(started) && Number.isFinite(ended) && ended >= started ? ended - started : 0;
}

function taskDurationMs(task: AgentTask): number {
  const started = Date.parse(task.startedAt ?? task.createdAt);
  const ended = Date.parse(task.finishedAt ?? "");
  return Number.isFinite(started) && Number.isFinite(ended) && ended >= started ? ended - started : 0;
}

function tokensFromUsage(usage: Record<string, number> | undefined): number {
  if (!usage) return 0;
  const total = numeric(usage.total_tokens ?? usage.totalTokens);
  if (total !== undefined) return total;
  const input = numeric(usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens);
  const output = numeric(usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens);
  if (input !== undefined || output !== undefined) return (input ?? 0) + (output ?? 0);
  return Object.entries(usage)
    .filter(([key]) => /token/i.test(key))
    .reduce((sum, [, value]) => sum + (numeric(value) ?? 0), 0);
}

function numeric(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function ratio(part: number, total: number): number {
  return total > 0 ? round(part / total) : 0;
}

function sum<T>(items: T[], value: (item: T) => number): number {
  return items.reduce((total, item) => total + value(item), 0);
}

function round(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function countBy(values: string[]): Record<string, number> {
  return values.reduce<Record<string, number>>((counts, value) => {
    counts[value] = (counts[value] ?? 0) + 1;
    return counts;
  }, {});
}

function unique(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}
