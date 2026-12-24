import { createHash } from "node:crypto";
import { createGeminiClient } from "@snarkroute/gemini";
import { normalizeProviderModelToV1Input, type ProviderModelInfoV1 } from "@snarkroute/model-catalog/dist/v1/index.js";

// Only models supported by our generateContent adapters; listing is not a successful inference.
const TEXT: Record<string, { prompt: number; completion: number }> = {
  // Google's announced change: the introductory tariff ends with 2026.
  get "gemini-3.8-flash"() {
    return Date.now() < Date.parse("2027-01-01T00:00:00.000Z")
      ? { prompt: 0.75 / 1e6, completion: 3.75 / 1e6 }
      : { prompt: 1.5 / 1e6, completion: 7.5 / 1e6 };
  },
  "gemini-3.5-flash-lite": { prompt: 0.30 / 1e6, completion: 2.50 / 1e6 },
  // Conservative upper bracket for prompts exceeding 200k tokens.
  "gemini-3.1-pro-preview": { prompt: 4 / 1e6, completion: 18 / 1e6 },
};
/**
 * Offered by the owner's Workshop panel only, deliberately not by the shared catalog: agent routing must not start
 * picking a newer paid model by itself. The panel caps a prompt at 8000 characters and 4 images, far below 200k
 * tokens, so 3.1 Pro is priced at its lower bracket there.
 */
const PANEL_TEXT: Record<string, { prompt: number; completion: number }> = {
  "gemini-4-neon": { prompt: 3 / 1e6, completion: 15 / 1e6 },
  "gemini-4-carbon": { prompt: 4 / 1e6, completion: 20 / 1e6 },
  "gemini-helium": { prompt: 1.5 / 1e6, completion: 7.5 / 1e6 },
  "gemini-3.1-pro-preview": { prompt: 2 / 1e6, completion: 12 / 1e6 },
};
const IMAGE = new Set(["gemini-3.1-flash-lite-image", "gemini-3.1-flash-image", "gemini-3.1-flash-image-preview", "gemini-3-pro-image", "gemini-3-pro-image-preview"]);
export type GeminiImagePrice = { input: number; output: number; inputImageTokens: number; perImage: Partial<Record<"1K" | "2K" | "4K", number>> };
/** Paid Standard, read on Google's own price page. The preview aliases are no longer on it, so they stay unpriced. */
const IMAGE_PRICE: Record<string, GeminiImagePrice> = {
  "gemini-3.1-flash-lite-image": { input: 0.25 / 1e6, output: 1.5 / 1e6, inputImageTokens: 1120, perImage: { "1K": 0.0336 } },
  "gemini-3.1-flash-image": { input: 0.5 / 1e6, output: 3 / 1e6, inputImageTokens: 1120, perImage: { "1K": 0.067, "2K": 0.101, "4K": 0.151 } },
  "gemini-3-pro-image": { input: 2 / 1e6, output: 12 / 1e6, inputImageTokens: 1120, perImage: { "1K": 0.134, "2K": 0.134, "4K": 0.24 } },
};
const IMAGE_PRICE_CHECKED = "2026-12-24T00:00:00.000Z";
const IMAGE_PRICE_EXPIRES = "2027-01-24T00:00:00.000Z";
export function geminiImagePrices() { return { models: IMAGE_PRICE, checkedAt: IMAGE_PRICE_CHECKED, expiresAt: IMAGE_PRICE_EXPIRES, source: PRICE_SOURCE }; }
const PRICE_CHECKED = "2026-12-24T00:00:00.000Z";
const PRICE_EXPIRES = "2027-01-24T00:00:00.000Z";
const PRICE_SOURCE = "https://aistudio.google.com/docs/pricing";

/** Same single source of truth for the Workshop panel: which exact ids the adapter can actually drive. */
export function geminiAdapterSupport(): {
  text: Record<string, { prompt: number; completion: number }>;
  image: string[];
  priceCheckedAt: string;
  priceExpiresAt: string;
  priceSourceUrl: string;
} {
  return { text: { ...TEXT, ...PANEL_TEXT }, image: [...IMAGE], priceCheckedAt: PRICE_CHECKED, priceExpiresAt: PRICE_EXPIRES, priceSourceUrl: PRICE_SOURCE };
}
let cache: { identity: string; at: number; value: Promise<ProviderModelInfoV1[]> } | undefined;

export async function geminiModelsForCatalogV1(): Promise<ProviderModelInfoV1[]> {
  const credential = process.env.GEMINI_API_KEY?.trim();
  if (!credential) { cache = undefined; return []; }
  const identity = createHash("sha256").update(credential).digest("hex");
  if (cache?.identity === identity && Date.now() - cache.at < 5 * 60_000) return cache.value;
  const value = createGeminiClient({ token: credential }).listModels(AbortSignal.timeout(10_000)).then(models => {
    return models.flatMap(model => {
      const id = model.name.replace(/^models\//, "");
      if (!model.supportedGenerationMethods?.includes("generateContent")) return [];
      const text = TEXT[id];
      const image = IMAGE.has(id);
      if (!text && !image) return [];
      const fresh = Date.now() < Date.parse(PRICE_EXPIRES);
      return [normalizeProviderModelToV1Input({
        provider: "gemini", providerModelId: id, originVendor: "google",
        displayName: (model.displayName || id) + " · Google API",
        inputTypes: ["text", "image"], outputTypes: image ? ["image"] : ["text"],
        capabilities: image ? ["image.generate", "image.edit", "image.reference"] : ["text.generate"],
        roles: image ? ["generator", "editor"] : ["generator"],
        availability: { status: "available", source: "live", configured: true },
        ...(text ? { pricing: {
          status: fresh ? "fresh" : "stale", source: "manual", currency: "USD", unit: "token",
          pricing: text, refreshedAt: PRICE_CHECKED, expiresAt: PRICE_EXPIRES
        } } : {}),
        metadata: { providerEndpoint: "generateContent", contextLength: model.inputTokenLimit, outputTokenLimit: model.outputTokenLimit,
          priceSourceUrl: PRICE_SOURCE, priceNote: image ? "Image pricing not used for autonomous text budgets" : "Paid Standard tier, including thinking; verified 2026-12-24; expires 2027-01-24" }
      })];
    });
  }).catch(() => {
    // Don't report a stale key/catalog as verified or expose an upstream error containing credentials.
    if (cache?.identity === identity) cache = undefined;
    return [];
  });
  cache = { identity, at: Date.now(), value };
  return value;
}
