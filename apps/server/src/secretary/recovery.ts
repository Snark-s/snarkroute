import type { AgentTask } from "../agent-ops/types";
import type { DiscussionTurn } from "./discussions";

const TECHNICAL_FAILURES = new Set(["process", "network", "timeout"]);

/**
 * Decide whether the Secretary may ask the existing queue to retry its own
 * answer task. This is deliberately pure: dispatch, quotas and acceptance stay
 * in AgentTaskService, while this module only enforces the Secretary boundary.
 */
export function canRecoverSecretaryTechnicalFailure(task: AgentTask, turn: DiscussionTurn): boolean {
  const attempt = task.attempts.at(-1);
  return task.agentId === "app:secretary"
    && task.spec.dispatch !== "manual"
    && !task.cancelRequestedAt
    && !(task.effects?.length)
    && attempt?.outcome === "failed"
    && TECHNICAL_FAILURES.has(attempt.failureClass ?? "")
    && (turn.recoveryAttempts ?? 0) < 1;
}

/** Keep the next dispatch inside the existing router, but avoid an immediate
 * blind repeat of the executor that just had a technical failure. */
export function prepareSecretaryTechnicalRecovery(task: AgentTask): void {
  const executor = task.attempts.at(-1)?.executor;
  if (!executor || task.spec.dispatch === "manual") return;
  task.excludedExecutors ??= {};
  task.excludedExecutors[executor] = "Секретарь: технический отказ; следующая попытка через другой разрешённый маршрут.";
  if (task.spec.executor && task.spec.executor !== "auto") task.spec.executor = "auto";
}

export const secretaryRecoveryLabel = (attempt: number) =>
  `Технический отказ исполнителя; возвращаю в общую очередь (попытка восстановления ${attempt}/1).`;
