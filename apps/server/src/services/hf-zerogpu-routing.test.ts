import { describe, it, expect } from "vitest";
import { assertModelInvocationPolicy, modelCostTier } from "./model-routing-policy";

describe("ZeroGPU financial permission", () => {
  it("classifies only approved anonymous HF models as free", () => {
    for (const id of ["pi-h3", "flow-dppo-flux2"]) {
      expect(modelCostTier("hf_zerogpu", id, {}, undefined, [])).toBe("free");
    }
    expect(modelCostTier("hf_zerogpu", "other-space", {}, undefined, [])).toBe("paid_or_unknown");
    expect(modelCostTier("openrouter", "pi-h3", {}, undefined, [])).toBe("paid_or_unknown");
  });

  it("passes only approved models through the server's payment guard", async () => {
    await expect(assertModelInvocationPolicy("hf_zerogpu", "pi-h3", {}, "ai.video.generate")).resolves.toBeUndefined();
    await expect(assertModelInvocationPolicy("hf_zerogpu", "flow-dppo-flux2", {}, "ai.image.generate")).resolves.toBeUndefined();
    await expect(assertModelInvocationPolicy("hf_zerogpu", "unknown-space", { routingPolicy: { allowPaid: true } }, "ai.image.generate"))
      .rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" });
  });
});
