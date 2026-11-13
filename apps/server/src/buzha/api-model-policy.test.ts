import { describe, expect, it } from "vitest";
import { evaluateBuzhaApiCandidate, exhaustedSubscriptionWaitOpensNextRung, rankBuzhaApiCandidates, type BuzhaApiModelCandidate } from "./api-model-policy";

const model = (overrides: Partial<BuzhaApiModelCandidate> = {}): BuzhaApiModelCandidate => ({
  provider: "openrouter",
  providerModelId: "family/model",
  displayName: "Family Model",
  costTier: "free",
  exposed: true,
  ...overrides
});

describe("Buzha API model admission (D-17)", () => {
  it("admits a free common-catalog model immediately when subscriptions are closed", () => {
    expect(evaluateBuzhaApiCandidate({ candidate: model(), rung: "tool", subscriptionUsable: false })).toMatchObject({ eligible: true, costTier: "free" });
  });

  it("rejects paid API on rungs 1-2", () => {
    for (const rung of ["tool", "stronger"] as const) {
      expect(evaluateBuzhaApiCandidate({ candidate: model({ costTier: "paid", estimatedCallUsd: 0.02, providerWeeklyRemainingUsd: 1 }), rung, subscriptionUsable: false }).eligible).toBe(false);
    }
  });

  it("rejects paid API without a known price or provider weekly limit on rungs 3-4", () => {
    expect(evaluateBuzhaApiCandidate({ candidate: model({ costTier: "paid", providerWeeklyRemainingUsd: 1 }), rung: "council", subscriptionUsable: false }).eligible).toBe(false);
    expect(evaluateBuzhaApiCandidate({ candidate: model({ costTier: "paid", estimatedCallUsd: 0.02 }), rung: "top", subscriptionUsable: false }).eligible).toBe(false);
  });

  it("admits paid API within a known weekly limit on rungs 3-4", () => {
    for (const rung of ["council", "top"] as const) {
      expect(evaluateBuzhaApiCandidate({ candidate: model({ costTier: "paid", estimatedCallUsd: 0.02, providerWeeklyRemainingUsd: 1 }), rung, subscriptionUsable: false })).toMatchObject({ eligible: true });
    }
  });

  it("never selects a hidden model", () => {
    expect(rankBuzhaApiCandidates({ candidates: [model({ exposed: false })], rung: "top", subscriptionUsable: false })[0]).toMatchObject({ eligible: false, reason: expect.stringContaining("скрыта") });
  });

  it("restored subscription takes priority over free and paid API", () => {
    const decisions = rankBuzhaApiCandidates({ candidates: [model(), model({ costTier: "paid", estimatedCallUsd: 0.02, providerWeeklyRemainingUsd: 1 })], rung: "top", subscriptionUsable: true });
    expect(decisions.every(candidate => !candidate.eligible)).toBe(true);
    expect(decisions.every(candidate => candidate.reason.includes("подписка"))).toBe(true);
  });

  it("does not open the next rung before the exhausted-subscription wait threshold (D-03/D-14: no launch counter)", () => {
    const waitingSinceMs = 0;
    expect(exhaustedSubscriptionWaitOpensNextRung({ waitingSinceMs, now: 5 * 60_000, subscriptionUsable: false })).toBe(false);
  });

  it("opens the next rung once both subscriptions have been unusable for the full wait threshold", () => {
    const waitingSinceMs = 0;
    expect(exhaustedSubscriptionWaitOpensNextRung({ waitingSinceMs, now: 15 * 60_000, subscriptionUsable: false })).toBe(true);
  });

  it("never opens the next rung while a subscription is usable, however long the task has waited", () => {
    expect(exhaustedSubscriptionWaitOpensNextRung({ waitingSinceMs: 0, now: 60 * 60_000, subscriptionUsable: true })).toBe(false);
  });
});
