import { describe, expect, it } from "vitest";
import { rankBuzhaApiModels, selectBuzhaApiModel, type BuzhaApiCandidate } from "./api-model-policy";

const model = (overrides: Partial<BuzhaApiCandidate> = {}): BuzhaApiCandidate => ({
  provider: "fixture", providerModelId: "fixture/model", displayName: "Fixture",
  costTier: "free", exposed: true, priceKnown: false, ...overrides
});

describe("Buzha shared-catalog API policy (D-17)", () => {
  it("selects a free model immediately when subscriptions are closed", () => {
    const paid = model({ providerModelId: "paid", displayName: "A paid", costTier: "paid", priceKnown: true, providerWeeklyLimitUsd: 5 });
    expect(selectBuzhaApiModel({ models: [paid, model()], subscriptionUsable: false, rung: "top" }))
      .toMatchObject({ providerModelId: "fixture/model", suitable: true });
  });

  it("prefers a usable subscription by rejecting every API fallback", () => {
    const ranked = rankBuzhaApiModels({ models: [model()], subscriptionUsable: true, rung: "top" });
    expect(ranked[0]).toMatchObject({ suitable: false });
    expect(ranked[0].reasons.join(" ")).toContain("есть годная подписка");
  });

  it("rejects paid API below council even with a price and limit", () => {
    const paid = model({ costTier: "paid", priceKnown: true, providerWeeklyLimitUsd: 5 });
    expect(selectBuzhaApiModel({ models: [paid], subscriptionUsable: false, rung: "stronger" })).toBeUndefined();
  });

  it.each([
    ["без лимита", { priceKnown: true }],
    ["без цены", { providerWeeklyLimitUsd: 5 }]
  ])("rejects paid API on council %s", (_label, overrides) => {
    const ranked = rankBuzhaApiModels({ models: [model({ costTier: "paid", ...overrides })], subscriptionUsable: false, rung: "council" });
    expect(ranked[0].suitable).toBe(false);
  });

  it("admits priced paid API with an owner limit only on council/top", () => {
    const paid = model({ costTier: "paid", priceKnown: true, providerWeeklyLimitUsd: 5 });
    expect(selectBuzhaApiModel({ models: [paid], subscriptionUsable: false, rung: "top" })?.reasons.join(" "))
      .toContain("требуется reserve");
  });

  it("never selects a model hidden by model-exposure", () => {
    const hidden = model({ exposed: false });
    expect(selectBuzhaApiModel({ models: [hidden], subscriptionUsable: false, rung: "top" })).toBeUndefined();
  });
});
