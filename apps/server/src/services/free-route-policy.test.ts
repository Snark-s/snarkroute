import { describe, expect, it } from "vitest";
import { assertModelInvocationPolicy } from "./model-routing-policy";

// 20.11.2026: the free API executor's first live call was refused: the live catalog carries no text prices, so every
// free OpenRouter route looked like "unknown cost". The provider's own fresh price list confirms a zero price.
describe("a free text route confirmed by the provider's price list", () => {
  const catalog = async () => [{ id: "gemma", displayName: "Gemma", provider: "openrouter", providerModelId: "google/gemma-4-31b-it:free", outputTypes: ["text"],
    availability: { status: "available", configured: true },
    providerRoutes: [{ provider: "openrouter", providerModelId: "google/gemma-4-31b-it:free", outputTypes: ["text"], availability: { status: "available", configured: true } }] }] as never;
  const price = (prompt: number, completion: number) => async () => ({ status: "fresh", source: "provider-cache", currency: "USD", unit: "token", pricing: { prompt, completion } }) as never;
  const call = (listed: () => Promise<never | undefined>) => assertModelInvocationPolicy("openrouter", "google/gemma-4-31b-it:free", {}, "ai.text", catalog, listed);

  it("is allowed without paid permission only when both prices are zero", async () => {
    await expect(call(price(0, 0))).resolves.toBeUndefined();
    await expect(call(price(0, 0.000001))).rejects.toMatchObject({ code: "PAID_PERMISSION_REQUIRED" });
    await expect(call(async () => undefined)).rejects.toMatchObject({ code: "PAID_PERMISSION_REQUIRED" });
  });

  it("does not open a model the catalog does not list as available", async () => {
    await expect(assertModelInvocationPolicy("openrouter", "other:free", {}, "ai.text", catalog, price(0, 0))).rejects.toMatchObject({ code: "PAID_PERMISSION_REQUIRED" });
  });
});
