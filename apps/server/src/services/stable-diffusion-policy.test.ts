import { describe, expect, it } from "vitest";
import { assertModelInvocationPolicy, modelCostTier } from "./model-routing-policy";

describe("SD invocation policy", () => {
  it("classifies local checkpoints as local without granting paid-provider permission", async () => {
    expect(modelCostTier("stable_diffusion", "actual-checkpoint", {}, undefined, ["image"])).toBe("local");
    await expect(assertModelInvocationPolicy("stable_diffusion", "actual-checkpoint", {}, "ai.image.generate")).resolves.toBeUndefined();
    await expect(assertModelInvocationPolicy("stable_diffusion", "actual-checkpoint", { routingPolicy: { localModels: "exclude" } }, "ai.image.generate")).rejects.toMatchObject({ code: "LOCAL_MODEL_EXCLUDED" });
  });
});
