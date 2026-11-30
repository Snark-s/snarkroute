/**
 * Owner, 30.11.2026: «У нас слишком сложная система. Слишком много звеньев.» Step 1 of the simplification
 * (doc «Как упростить агентную систему»): every link fails loudly instead of rescuing.
 *
 * Week of 23–30.11: 48 tasks, 10 accepted; the Acceptor made 279 decisions, 10 of them "accept"; one mailing
 * day spent 12 Codex runs going up the approach ladder on a sub-task that had no mail tools at all.
 *
 * With the policy on (the default):
 *  - an approach gets at most SIMPLE_MAX_ATTEMPTS runs — the first one and a single return from the Acceptor;
 *  - there is one approach: no "stronger executor" / "council" / "top" rungs unless a spec asks for them
 *    explicitly with retry.maxStrategies;
 *  - agents do not delegate sub-tasks to themselves; a sub-task is only a step of an owner's goal;
 *  - Buzha's inbox heartbeat does not resubmit unbound records as new tasks;
 *  - step 2: smart models by subscription only for the owner's work (AgentTaskService.ownerWork); an agent's own
 *    task that no free or local executor can take fails at once with the reason.
 * An owner's explicit extra attempt (reviseBudget) still counts on top of the cap.
 *
 * SNARK_SIMPLE=0 in the server's environment returns the previous behaviour, one line to roll back.
 */
export const SIMPLE_MAX_ATTEMPTS = 2;

/** Step 2: smart models (subscription tier) only for the owner's work — AgentTaskService.ownerWork. */
export const SMART_OWNER_ONLY_REASON = "умные модели по подписке — только для работы владельца (его задачи, шаги его целей, регулярное)";

export function simplePolicy(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SNARK_SIMPLE !== "0";
}

/** Runs allowed on one approach: the spec's own number, capped by the policy unless the owner added attempts. */
export function attemptLimit(spec: { retry?: { maxAttempts?: number } }, ownerExtra = 0, env: NodeJS.ProcessEnv = process.env): number {
  const asked = spec.retry?.maxAttempts ?? 4;
  if (!simplePolicy(env)) return asked;
  return Math.min(asked, SIMPLE_MAX_ATTEMPTS + ownerExtra);
}

/** Approaches allowed: one under the policy, unless the spec names its own number. */
export function strategyLimit(spec: { retry?: { maxStrategies?: number } }, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  if (spec.retry?.maxStrategies !== undefined) return spec.retry.maxStrategies;
  return simplePolicy(env) ? 1 : fallback;
}
