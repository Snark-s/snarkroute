import { describe, expect, it } from "vitest";
import { textPriceFromList } from "./provider-prices";
import { estimateTextCostUsd } from "./ladder";

// 13.11.2026: the live catalog carried no text prices, so the ladder and API reviewers never made a paid call.
const NOW = Date.parse("2026-11-13T08:00:00Z");
const list = (models: Record<string, unknown>, expiresAt = "2026-11-13T17:22:43Z") => ({ fetchedAt: "2026-11-13T05:22:43Z", expiresAt, models } as never);

describe("text prices from the providers' own price lists", () => {
  it("reads OpenRouter's USD per token", () => {
    const price = textPriceFromList(list({ "google/gemini-3.8-flash": { currency: "USD", pricing: { prompt: "0.00000075", completion: "0.00000375" } } }), "google/gemini-3.8-flash", NOW);
    expect(price).toMatchObject({ status: "fresh", source: "provider-cache", currency: "USD", unit: "token", pricing: { prompt: 0.00000075, completion: 0.00000375 } });
    expect(estimateTextCostUsd(price as never, 1000, 1000)).toBeCloseTo(0.0045, 6);
  });

  it("reads Polza's RUB per million tokens as RUB per token", () => {
    const price = textPriceFromList(list({ "openai/gpt-4o": { currency: "RUB", pricing: { prompt_per_million: "303.81225", completion_per_million: "1215.249" } } }), "openai/gpt-4o", NOW);
    expect(price?.currency).toBe("RUB");
    expect(price?.pricing.prompt).toBeCloseTo(0.00030381225, 12);
    expect(estimateTextCostUsd(price as never, 1_000_000, 0, 100)).toBeCloseTo(3.0381225, 5);
  });

  it("an expired list, an unknown model or a price without completion gives no price", () => {
    const models = { a: { currency: "USD", pricing: { prompt: "0.000001", completion: "0.000002" } }, b: { currency: "USD", pricing: { prompt: "0.000001" } } };
    expect(textPriceFromList(list(models, "2026-11-13T07:00:00Z"), "a", NOW)).toBeUndefined();
    expect(textPriceFromList(list(models), "missing", NOW)).toBeUndefined();
    expect(textPriceFromList(list(models), "b", NOW)).toBeUndefined();
    expect(textPriceFromList(list(models), "a", NOW)?.pricing.completion).toBe(0.000002);
  });

  // 20.11.2026: the free API executor found no free model because zero prices were dropped as "no price".
  it("a zero price is a price only when the caller looks for free routes", () => {
    const models = { "google/gemma-4-31b-it:free": { currency: "USD", pricing: { prompt: "0", completion: "0" } } };
    expect(textPriceFromList(list(models), "google/gemma-4-31b-it:free", NOW)).toBeUndefined();
    const free = textPriceFromList(list(models), "google/gemma-4-31b-it:free", NOW, { allowFree: true });
    expect(free).toMatchObject({ status: "fresh", pricing: { prompt: 0, completion: 0 } });
    expect(estimateTextCostUsd(free as never, 1000, 1000)).toBeUndefined();
  });
});
