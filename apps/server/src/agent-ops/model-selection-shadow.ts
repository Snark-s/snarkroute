import { inferTaskKind, type RouteCandidate } from "./router";
import type { AcceptanceReview, AgentTask } from "./types";

/** Capture the current router's recommendation without changing dispatch. */
export function beginModelSelectionShadow(task: AgentTask, candidates: RouteCandidate[], at: string): NonNullable<NonNullable<AgentTask["routing"]>["shadow"]> | undefined {
  const recommended = candidates.find(candidate => candidate.suitable && candidate.available);
  if (!recommended) return undefined;
  return {
    recommendedExecutor: recommended.executorId,
    ...(recommended.model ? { recommendedModel: recommended.model } : {}),
    taskKind: inferTaskKind(task.spec),
    predictedAt: at
  };
}

/** Join the independent Acceptor result to the prediction in the existing task record. */
export function observeModelSelectionReview(task: AgentTask, review: AcceptanceReview): void {
  const shadow = task.routing?.shadow;
  if (!shadow || !["accept", "continue", "change_approach"].includes(review.decision)) return;
  shadow.reviewId = review.id;
  shadow.accepted = review.decision === "accept";
  const attempt = task.attempts.find(candidate => candidate.executor === shadow.actualExecutor) ?? task.attempts.at(-1);
  if (attempt?.model) shadow.actualModel = attempt.model;
  const started = task.startedAt ? Date.parse(task.startedAt) : Number.NaN;
  const finished = task.finishedAt ? Date.parse(task.finishedAt) : Number.NaN;
  shadow.observation = {
    attempts: task.attempts.length,
    ...(Number.isFinite(started) && Number.isFinite(finished) ? { durationMs: Math.max(0, finished - started) } : {}),
    errors: task.attempts.flatMap(candidate => candidate.error ? [candidate.error] : []),
    ...(task.result?.usage ? { usage: { ...task.result.usage } } : {}),
    ...(task.result?.cost ? { providerCost: task.result.cost.providerCost } : {})
  };
}
