import { createGeminiClient } from "@snarkroute/gemini";
import type { PricingQuote } from "@snarkroute/core";
import type { NodeRunner, ProviderUsageEvent } from "@snarkroute/executor";
import { isGeminiFreeEnabled } from "../services/env";

/**
 * Free Gemini channel as a provider of its own (`gemini_free`), separate from the paid `gemini`.
 *
 * Fail-closed by design: it has its own credential (`GEMINI_FREE_API_KEY`) of a Google Cloud project with billing
 * disabled, and never falls back to `GEMINI_API_KEY`, to the paid Gemini provider or to any other paid route when the
 * key is missing, the quota is spent or the call fails. Free-ness is a property of that no-billing project, so the
 * catalog states the project and the check date instead of claiming a price list.
 *
 * Owner's live check 19.12.2026 (project snarkradar-518211, billing disabled, generativelanguage.googleapis.com
 * enabled): model lookup HTTP 200 and generateContent HTTP 200 for gemini-4-hydrogen. The key itself was never saved
 * anywhere by that check; the owner enters it once into the Workshop's own field.
 */
export const GEMINI_FREE_PROVIDER = "gemini_free";
/** The smart free models of the channel, best first. Helium replaced Hydrogen on 18.12.2026 with the same free tier. */
export const GEMINI_FREE_MODELS = ["gemini-helium", "gemini-4-hydrogen"] as const;
export const GEMINI_FREE_MODEL: string = GEMINI_FREE_MODELS[0];
export const GEMINI_FREE_KEY_ENV = "GEMINI_FREE_API_KEY";
export const GEMINI_FREE_API_HOST = "generativelanguage.googleapis.com";
export const GEMINI_FREE_ENDPOINT = `https://${GEMINI_FREE_API_HOST}/v1beta/models/${GEMINI_FREE_MODEL}:generateContent`;
/** The Google project the free-of-charge claim depends on; checked by the owner, re-verify before the expiry below. */
export const GEMINI_FREE_PROJECT = "snarkradar-518211";
export const GEMINI_FREE_PRICE_CHECKED = "2026-12-19T00:00:00.000Z";
export const GEMINI_FREE_PRICE_EXPIRES = "2027-03-01T00:00:00.000Z";
export const GEMINI_FREE_MISSING_KEY_MESSAGE =
  `${GEMINI_FREE_KEY_ENV} is not configured; the free Gemini channel stays closed and never uses the paid Gemini key. `
  + "Open the Workshop → API-ключи and paste the key of the no-billing Google project.";

/** Transient HTTP statuses of the Google API: a bounded retry is allowed, everything else fails closed. */
const TRANSIENT_STATUS = new Set([500, 502, 503, 504]);
const MAX_TRANSIENT_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 500;

export class GeminiFreeUnavailableError extends Error {
  readonly code = "GEMINI_FREE_UNAVAILABLE";
  readonly retryable = false;
  constructor(message: string) {
    super(message);
    this.name = "GeminiFreeUnavailableError";
  }
}

export function geminiFreeApiKey(): string | undefined {
  const key = process.env[GEMINI_FREE_KEY_ENV]?.trim();
  return key ? key : undefined;
}

/** The free client, always with its own explicit token: an absent key must never fall through to the paid env key. */
export function createGeminiFreeClient(options: { fetchImpl?: typeof fetch } = {}) {
  const token = geminiFreeApiKey();
  if (!token) throw new GeminiFreeUnavailableError(GEMINI_FREE_MISSING_KEY_MESSAGE);
  return createGeminiClient({ token, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
}

/** HTTP status of an adapter error ("Gemini request failed (429): ..."), when it carries one. */
export function geminiFreeErrorStatus(error: unknown): number | undefined {
  const match = /request failed \((\d{3})\)/.exec(error instanceof Error ? error.message : String(error));
  return match ? Number(match[1]) : undefined;
}

/** What exactly Google closed: the minute or the day, how much is allowed. The full body is long and hides it at the end. */
export function geminiFreeLimit(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const ids = [...new Set([...text.matchAll(/"quotaId":\s*"([^"]+)"/g)].map(match => match[1]!))], values = [...text.matchAll(/"quotaValue":\s*"(\d+)"/g)].map(match => match[1]!), wait = /"retryDelay":\s*"([^"]+)"/.exec(text)?.[1];
  if (!ids.length) return "";
  const what = ids.map((id, i) => `${/PerDay/i.test(id) ? "за сутки" : /PerMinute/i.test(id) ? "за минуту" : id}${/Token/i.test(id) ? ", токены" : /Request/i.test(id) ? ", запросы" : ""}${values[i] ? `: ${values[i]}` : ""}`);
  return `Закрыт лимит ${what.join("; ")}${wait ? `. Google просит подождать ${wait}` : ""}. `;
}

/** A provider message never leaves the key in it, even if a future error body were to echo a credential. */
export function sanitizeGeminiFreeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const key = geminiFreeApiKey();
  return (key ? text.split(key).join("***") : text).slice(0, 1000);
}

export function geminiFreeTransient(error: unknown): boolean {
  const status = geminiFreeErrorStatus(error);
  if (status !== undefined) return TRANSIENT_STATUS.has(status);
  // No HTTP status at all: a network drop or an aborted socket, not a refusal from Google.
  const name = error instanceof Error ? error.name : "";
  return name === "TypeError" || name === "FetchError";
}

/**
 * One free generateContent call with bounded retries for transient failures only. 429 (quota or rate limit) and every
 * other refusal fail closed at once: the free channel does not escalate to the paid one (D-17).
 */
export async function geminiFreeGenerateText(input: {
  prompt: string;
  systemPrompt?: string;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  model?: string;
  /** Images the caller attached himself, already read. */
  images?: Array<{ mimeType: string; dataBase64: string }>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ text: string; output: unknown; model: string }> {
  const model = input.model?.trim() || GEMINI_FREE_MODEL;
  const client = createGeminiFreeClient({ ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}) });
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await client.generateText(model, [{ text: input.prompt }, ...(input.images ?? []).map(image => ({ inlineData: { mimeType: image.mimeType, data: image.dataBase64 } }))], input.systemPrompt, input.signal, input.maxOutputTokens);
      const text = result.text?.trim();
      if (!text) throw new GeminiFreeUnavailableError(`Бесплатный Gemini (${model}) не вернул текст.`);
      return { text, output: result.output, model };
    } catch (error) {
      if (error instanceof GeminiFreeUnavailableError) throw error;
      if (input.signal?.aborted) throw error;
      if (attempt >= MAX_TRANSIENT_RETRIES || !geminiFreeTransient(error)) {
        const status = geminiFreeErrorStatus(error);
        throw new GeminiFreeUnavailableError(status === 429
          ? `Бесплатный Gemini (${model}): лимит провайдера исчерпан или частота ограничена (429); перехода на платный канал нет. ${geminiFreeLimit(error)}${sanitizeGeminiFreeError(error)}`
          : `Бесплатный Gemini (${model}) недоступен: ${sanitizeGeminiFreeError(error)}`);
      }
      await sleep(RETRY_BASE_DELAY_MS * (attempt + 1));
    }
  }
}

/** Cost of a free call: zero, with the provenance the claim rests on; never silently "unknown". */
export function geminiFreePricingQuote(model: string, logicalModel?: string): PricingQuote {
  return {
    ...(logicalModel ? { logicalModel } : {}),
    provider: GEMINI_FREE_PROVIDER,
    providerModel: model,
    capability: "text.generate",
    estimatedCost: 0,
    currency: "USD",
    pricingSource: `google_no_billing_project:${GEMINI_FREE_PROJECT}`,
    confidence: "estimated",
    pricingStatus: Date.now() < Date.parse(GEMINI_FREE_PRICE_EXPIRES) ? "fresh" : "stale",
    pricingUpdatedAt: GEMINI_FREE_PRICE_CHECKED,
    pricingExpiresAt: GEMINI_FREE_PRICE_EXPIRES,
    breakdown: { prompt: 0, completion: 0 },
    warnings: [`Бесплатность зависит от проекта Google ${GEMINI_FREE_PROJECT} с выключенным биллингом; проверено ${GEMINI_FREE_PRICE_CHECKED.slice(0, 10)}, перепроверить до ${GEMINI_FREE_PRICE_EXPIRES.slice(0, 10)}.`]
  };
}

/** Text node runner of the free channel: same output shape as other text providers, own provider identity. */
export function createGeminiFreeTextNodeRunner(options: { fetchImpl?: typeof fetch } = {}): NodeRunner {
  return async ({ node, params, inputs, context }) => {
    if (!isGeminiFreeEnabled()) throw new GeminiFreeUnavailableError(GEMINI_FREE_MISSING_KEY_MESSAGE);
    const model = stringParam(params.providerModelId) ?? stringParam(params.model) ?? GEMINI_FREE_MODEL;
    const prompt = stringParam(inputs.prompt) ?? stringParam(params.prompt) ?? "";
    if (!prompt.trim()) throw new GeminiFreeUnavailableError("Бесплатный Gemini: пустой запрос, вызова не было.");
    const systemPrompt = stringParam(inputs.systemPrompt) ?? stringParam(params.systemPrompt);
    const requestedMax = numberParam(params.max_tokens ?? params.maxOutputTokens);
    const result = await geminiFreeGenerateText({
      prompt, model,
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(requestedMax && requestedMax > 0 ? { maxOutputTokens: Math.floor(requestedMax) } : {}),
      ...(context.signal ? { signal: context.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {})
    });
    const pricingQuote = geminiFreePricingQuote(model, stringParam(params.model));
    const usage = result.output && typeof result.output === "object"
      ? (result.output as Record<string, unknown>).usageMetadata as Record<string, unknown> | undefined
      : undefined;
    return {
      output: {
        text: result.text,
        output: result.output,
        provider: GEMINI_FREE_PROVIDER,
        model,
        providerModel: model,
        cost: { estimated: true, currency: "USD", amountUsd: 0, source: pricingQuote.pricingSource, note: pricingQuote.warnings?.[0] },
        estimatedCost: 0,
        estimatedCostCurrency: "USD",
        estimatedCostConfidence: pricingQuote.confidence,
        pricingSource: pricingQuote.pricingSource,
        pricingQuote,
        actualUsage: usage,
        actualCost: 0,
        actualCostCurrency: "USD",
        status: "succeeded"
      },
      logs: [`Generated free Gemini text with ${model} (${GEMINI_FREE_PROVIDER}, project ${GEMINI_FREE_PROJECT})`],
      provenance: { provider: GEMINI_FREE_PROVIDER, model },
      providerUsage: {
        provider: GEMINI_FREE_PROVIDER,
        model,
        nodeId: node.id,
        nodeType: node.type,
        status: "succeeded",
        providerModel: model,
        estimatedCost: 0,
        actualCost: 0,
        actualCostCurrency: "USD",
        pricingHint: pricingQuote.pricingSource,
        pricingSource: pricingQuote.pricingSource,
        pricingQuote
      } satisfies ProviderUsageEvent
    };
  };
}

function stringParam(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() ? value : undefined;
  if (value && typeof value === "object" && typeof (value as { text?: unknown }).text === "string") {
    const text = (value as { text: string }).text;
    return text.trim() ? text : undefined;
  }
  return undefined;
}

function numberParam(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}
