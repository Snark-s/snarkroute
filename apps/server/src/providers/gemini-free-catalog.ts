import { createHash } from "node:crypto";
import { normalizeProviderModelToV1Input, type ProviderModelInfoV1 } from "@snarkroute/model-catalog/dist/v1/index.js";
import {
  createGeminiFreeClient, geminiFreeApiKey, GEMINI_FREE_MODELS, GEMINI_FREE_PRICE_CHECKED, GEMINI_FREE_PRICE_EXPIRES,
  GEMINI_FREE_PROJECT, GEMINI_FREE_PROVIDER, GEMINI_FREE_KEY_ENV
} from "./gemini-free";

/**
 * Model Catalog V1 entries of the free Gemini channel. Separate provider, separate credential, fail-closed:
 * without the key, without a live listing of the model, or with the free claim expired the catalog returns nothing,
 * so routing never offers it and never substitutes the paid Gemini.
 */
const CACHE_MS = 5 * 60_000;
let cache: { identity: string; at: number; value: Promise<ProviderModelInfoV1[]> } | undefined;

export function resetGeminiFreeCatalogCache(): void { cache = undefined; }

export async function geminiFreeModelsForCatalogV1(): Promise<ProviderModelInfoV1[]> {
  const credential = geminiFreeApiKey();
  if (!credential) { cache = undefined; return []; }
  // The free-of-charge claim rests on the no-billing project and the owner's check; once it expires the channel closes
  // rather than quietly turning into a paid one.
  if (!(Date.now() < Date.parse(GEMINI_FREE_PRICE_EXPIRES))) { cache = undefined; return []; }
  const identity = createHash("sha256").update(credential).digest("hex");
  if (cache?.identity === identity && Date.now() - cache.at < CACHE_MS) return cache.value;
  const value = createGeminiFreeClient().listModels(AbortSignal.timeout(10_000)).then(models => {
    return GEMINI_FREE_MODELS.flatMap(id => {
    const entry = models.find(model => model.name.replace(/^models\//, "") === id);
    // Listing is not a successful inference, but a model the project cannot even see is never offered.
    if (!entry || !entry.supportedGenerationMethods?.includes("generateContent")) return [];
    return [normalizeProviderModelToV1Input({
      provider: GEMINI_FREE_PROVIDER,
      providerModelId: id,
      originVendor: "google",
      displayName: `${entry.displayName || id} · Google API (бесплатный проект)`,
      inputTypes: ["text", "image"],
      outputTypes: ["text"],
      capabilities: ["text.generate"],
      roles: ["generator"],
      availability: { status: "available", source: "live", configured: true },
      pricing: {
        status: "fresh", source: "manual", currency: "USD", unit: "token",
        pricing: { prompt: 0, completion: 0, request: 0 },
        refreshedAt: GEMINI_FREE_PRICE_CHECKED, expiresAt: GEMINI_FREE_PRICE_EXPIRES
      },
      metadata: {
        providerEndpoint: "generateContent",
        contextLength: entry.inputTokenLimit,
        outputTokenLimit: entry.outputTokenLimit,
        credentialEnv: GEMINI_FREE_KEY_ENV,
        googleProject: GEMINI_FREE_PROJECT,
        billing: "disabled",
        // Not asserted: no accepted tool-use run of this model has been recorded yet.
        toolCalling: "unverified",
        priceNote: `Бесплатно, пока в проекте Google ${GEMINI_FREE_PROJECT} выключен биллинг; проверено владельцем ${GEMINI_FREE_PRICE_CHECKED.slice(0, 10)}, перепроверить до ${GEMINI_FREE_PRICE_EXPIRES.slice(0, 10)}. Платный ключ Gemini здесь не используется.`
      }
    })];
    });
  }).catch(() => {
    // A stale or rejected key must not be reported as a verified free source, and the error must not be cached.
    if (cache?.identity === identity) cache = undefined;
    return [];
  });
  cache = { identity, at: Date.now(), value };
  return value;
}
