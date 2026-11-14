import { describe, expect, it } from "vitest";
import { fallbackProviderModelsForCatalogV1, modelOptionsForNodeV1 } from "../services/model-catalog-v1";
import { modelCostTier } from "../services/model-routing-policy";

const ID = "nvidia/nemotron-3-ultra-550b-a55b";

describe("NVIDIA NIM integration with the unified SnarkRoute model catalog", () => {
  it("registers Nemotron under the NVIDIA provider only when credentials exist", () => {
    const old = process.env.NVIDIA_API_KEY;
    try {
      delete process.env.NVIDIA_API_KEY;
      const without = fallbackProviderModelsForCatalogV1().find(m => m.provider === "nvidia" && m.providerModelId === ID);
      expect(without).toMatchObject({ provider: "nvidia", availability: { configured: false, status: "unavailable" } });
      process.env.NVIDIA_API_KEY = "test-nvidia-key";
      const withKey = fallbackProviderModelsForCatalogV1().find(m => m.provider === "nvidia" && m.providerModelId === ID);
      expect(withKey).toMatchObject({ provider: "nvidia", availability: { configured: true, status: "available" } });
    } finally {
      if (old === undefined) delete process.env.NVIDIA_API_KEY;
      else process.env.NVIDIA_API_KEY = old;
    }
  });

  it("does not silently assume trial access has verified zero pricing", () => {
    expect(modelCostTier("nvidia", ID, {}, undefined, ["text"])).toBe("paid_or_unknown");
  });
});
