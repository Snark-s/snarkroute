import { describe, expect, it } from "vitest";
import { fallbackProviderModelsForCatalogV1, assembleProviderModelsV1, modelOptionsForNodeV1 } from "../services/model-catalog-v1";

describe("NVIDIA route in shared ai.text model picker", () => {
  it("offers Nemotron through the nvidia provider rather than OpenRouter", () => {
    const old = process.env.NVIDIA_API_KEY;
    process.env.NVIDIA_API_KEY = "fake-test-key";
    try {
      const catalog = assembleProviderModelsV1(fallbackProviderModelsForCatalogV1());
      const options = modelOptionsForNodeV1("ai.text", catalog);
      const match = options.find(option => option.providerRoutes?.some(route => route.provider === "nvidia" && route.providerModelId === "nvidia/nemotron-3-ultra-550b-a55b") || option.provider === "nvidia" && option.providerModelId === "nvidia/nemotron-3-ultra-550b-a55b");
      expect(match).toBeDefined();
      const routes = match?.providerRoutes ?? [match];
      expect(routes.some(route => route?.provider === "nvidia")).toBe(true);
    } finally {
      if (old === undefined) delete process.env.NVIDIA_API_KEY;
      else process.env.NVIDIA_API_KEY = old;
    }
  });
});
