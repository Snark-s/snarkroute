import { readFile } from "node:fs/promises";

/**
 * Per-token text prices from the providers' own price lists (data/cache/model-pricing). 13.11.2026: no text model of
 * the live catalog carried a price, so every paid call of the D-17 ladder and of D-18 reviewers was refused as
 * "price unknown" — the owner's weekly limits had never been spent. A price counts only until its list expires.
 */
export type TokenPricing = { status: "fresh"; source: "provider-cache"; currency: "USD" | "RUB"; unit: "token"; pricing: { prompt: number; completion: number }; refreshedAt?: string };
type PriceList = { fetchedAt?: string; expiresAt?: string; models?: Record<string, { currency?: string; pricing?: Record<string, unknown> }> };

const number = (value: unknown) => { const parsed = typeof value === "string" ? Number(value) : value; return typeof parsed === "number" && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined; };

/** One model's price from a provider's price list; undefined when the list is stale or the model has no text price. */
/** allowFree: a zero price is returned too (finding free routes); by default it is not a price to estimate a paid call with. */
export function textPriceFromList(list: PriceList | undefined, providerModelId: string, now = Date.now(), options: { allowFree?: boolean } = {}): TokenPricing | undefined {
  if (!list?.models || !list.expiresAt || Date.parse(list.expiresAt) <= now) return undefined;
  const entry = list.models[providerModelId];
  if (!entry?.pricing) return undefined;
  const currency = String(entry.currency ?? entry.pricing.currency ?? "USD").toUpperCase();
  if (currency !== "USD" && currency !== "RUB") return undefined;
  // OpenRouter lists USD per token; Polza lists RUB per million tokens.
  const perToken = (key: string) => number(entry.pricing![key]) ?? (number(entry.pricing![`${key}_per_million`]) !== undefined ? number(entry.pricing![`${key}_per_million`])! / 1_000_000 : undefined);
  const prompt = perToken("prompt"), completion = perToken("completion");
  if (prompt === undefined || completion === undefined || prompt < 0 || completion < 0 || prompt + completion <= 0 && !options.allowFree) return undefined;
  return { status: "fresh", source: "provider-cache", currency, unit: "token", pricing: { prompt, completion }, ...(list.fetchedAt ? { refreshedAt: list.fetchedAt } : {}) };
}

export class ProviderPrices {
  private lists = new Map<string, { at: number; list?: PriceList }>();
  constructor(private readonly files: Record<string, string>, private readonly now: () => number = Date.now) {}

  /** Fresh per-token price of a text model, or undefined: then a paid call is not made. */
  async textPrice(provider: string, providerModelId: string, options: { allowFree?: boolean } = {}): Promise<TokenPricing | undefined> {
    const file = this.files[provider];
    if (!file) return undefined;
    const cached = this.lists.get(provider);
    // Re-read at most once a minute: the refresh job rewrites the file in place.
    if (!cached || this.now() - cached.at > 60_000) {
      const list = await readFile(file, "utf8").then(text => JSON.parse(text) as PriceList).catch(() => undefined);
      this.lists.set(provider, { at: this.now(), list });
    }
    return textPriceFromList(this.lists.get(provider)!.list, providerModelId, this.now(), options);
  }
}
