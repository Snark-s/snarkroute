import type { LadderRung } from "../agent-ops/ladder";

/** A projection of a model from the shared live catalog. Buzha never persists
 * these entries and does not maintain a second model registry (D-06, D-10). */
export type BuzhaApiModelCandidate = {
  provider: string;
  providerModelId: string;
  displayName: string;
  costTier: "free" | "paid";
  exposed: boolean;
  estimatedCallUsd?: number;
  providerWeeklyRemainingUsd?: number;
};

export type BuzhaApiCandidateDecision = BuzhaApiModelCandidate & {
  eligible: boolean;
  reason: string;
};

const paidRungs = new Set<LadderRung>(["council", "top"]);

/**
 * D-17 admission policy for a Buzha API model selected from the common catalog.
 * Reservation and settlement remain the caller's responsibility immediately
 * around every paid inference; this function only makes routing auditable.
 */
export function evaluateBuzhaApiCandidate(input: {
  candidate: BuzhaApiModelCandidate;
  rung: LadderRung;
  subscriptionUsable: boolean;
}): BuzhaApiCandidateDecision {
  const { candidate, rung, subscriptionUsable } = input;
  const reject = (reason: string): BuzhaApiCandidateDecision => ({ ...candidate, eligible: false, reason });
  if (!candidate.exposed) return reject("Модель скрыта владельцем в model-exposure.");
  if (subscriptionUsable) return reject("Годная подписка открыта и имеет приоритет над API.");
  if (candidate.costTier === "free") return { ...candidate, eligible: true, reason: "Бесплатная API-модель доступна при закрытых подписках." };
  if (!paidRungs.has(rung)) return reject("Платный API разрешён только на ступенях council и top (D-17).");
  if (!(candidate.estimatedCallUsd && candidate.estimatedCallUsd > 0)) return reject("Цена вызова неизвестна: платный API не выполняется.");
  if (!(candidate.providerWeeklyRemainingUsd && candidate.providerWeeklyRemainingUsd >= candidate.estimatedCallUsd)) {
    return reject("Недельный лимит провайдера не задан или его остатка недостаточно для резерва.");
  }
  return { ...candidate, eligible: true, reason: "Платный API допустим на верхней ступени; перед вызовом обязателен reserve, после вызова settle." };
}

export function rankBuzhaApiCandidates(input: {
  candidates: BuzhaApiModelCandidate[];
  rung: LadderRung;
  subscriptionUsable: boolean;
}): BuzhaApiCandidateDecision[] {
  return input.candidates
    .map(candidate => evaluateBuzhaApiCandidate({ ...input, candidate }))
    .sort((a, b) => Number(b.eligible) - Number(a.eligible) || Number(a.costTier === "paid") - Number(b.costTier === "paid"));
}

/**
 * D-17 requirement 4: a task waiting only because both subscriptions are closed must not wait forever, but D-14
 * forbids a subscription launch counter. So the rule is real elapsed time, not an attempt count: once the quota
 * ledger has reported both subscriptions unusable for at least `thresholdMs` in a row, that counts as "способ
 * закрыт" (D-03) and the task may open the next rung without burning a retry. The default mirrors the quota
 * ledger's own re-check backoff for an unreported reset time (`UNKNOWN_RESET_BACKOFF_MS`,
 * `agent-ops/quota-ledger.ts`), so this rule never fires faster than the ledger itself would re-check.
 */
export const EXHAUSTED_SUBSCRIPTION_WAIT_MS = 15 * 60_000;

export function exhaustedSubscriptionWaitOpensNextRung(input: {
  /** When the task started waiting with no usable subscription, epoch ms. */
  waitingSinceMs: number;
  now: number;
  /** Whether at least one subscription candidate is usable right now, per the quota ledger. */
  subscriptionUsable: boolean;
  thresholdMs?: number;
}): boolean {
  if (input.subscriptionUsable) return false;
  return input.now - input.waitingSinceMs >= (input.thresholdMs ?? EXHAUSTED_SUBSCRIPTION_WAIT_MS);
}
