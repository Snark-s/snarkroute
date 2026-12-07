/**
 * D-17 policy for Buzha API fallbacks. The caller supplies models from the
 * shared SnarkRoute catalog; this module deliberately owns no catalog or
 * registry of its own (D-06/D-10).
 */
export type BuzhaApiCandidate = {
  provider: string;
  providerModelId: string;
  displayName: string;
  costTier: "free" | "paid";
  exposed: boolean;
  priceKnown: boolean;
  providerWeeklyLimitUsd?: number;
};

export type BuzhaApiRoutingCandidate = BuzhaApiCandidate & {
  suitable: boolean;
  reasons: string[];
};

export type BuzhaApiPolicyInput = {
  models: BuzhaApiCandidate[];
  subscriptionUsable: boolean;
  rung: "tool" | "stronger" | "council" | "top";
};

/** Returns every catalog candidate for routing visibility, with the best legal
 * candidate first. Hidden models remain visible only as rejected evidence and
 * can never be selected. */
export function rankBuzhaApiModels(input: BuzhaApiPolicyInput): BuzhaApiRoutingCandidate[] {
  const paidRung = input.rung === "council" || input.rung === "top";
  return input.models.map(model => {
    const reasons: string[] = [];
    let suitable = true;
    if (!model.exposed) { suitable = false; reasons.push("модель скрыта владельцем (model-exposure)"); }
    if (input.subscriptionUsable) { suitable = false; reasons.push("есть годная подписка; API fallback закрыт"); }
    if (model.costTier === "paid") {
      if (!paidRung) { suitable = false; reasons.push("платный API разрешён только на ступенях council/top (D-17)"); }
      if (!(model.providerWeeklyLimitUsd && model.providerWeeklyLimitUsd > 0)) { suitable = false; reasons.push("у провайдера нет недельного лимита владельца"); }
      if (!model.priceKnown) { suitable = false; reasons.push("цена вызова неизвестна"); }
    }
    if (suitable) reasons.push(model.costTier === "free"
      ? "бесплатная API-модель годна при закрытых подписках"
      : `платная API-модель годна на ступени ${input.rung}; требуется reserve перед каждым вызовом`);
    return { ...model, suitable, reasons };
  }).sort((a, b) => Number(b.suitable) - Number(a.suitable)
    || Number(b.costTier === "free") - Number(a.costTier === "free")
    || a.displayName.localeCompare(b.displayName));
}

export function selectBuzhaApiModel(input: BuzhaApiPolicyInput): BuzhaApiRoutingCandidate | undefined {
  return rankBuzhaApiModels(input).find(candidate => candidate.suitable);
}
