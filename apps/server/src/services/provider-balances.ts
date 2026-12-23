/**
 * What is left on the owner's paid API accounts, read from each provider's own balance endpoint.
 * A provider that publishes no balance API is reported as such, never guessed. Keys stay in .env and
 * are sent only to their own provider. Read-only: nothing here spends or tops up.
 */
export type ProviderBalance = {
  id: string; label: string; configured: boolean;
  state: "ok" | "not_configured" | "not_reported" | "error";
  amount?: number; currency?: "USD" | "RUB" | "credits";
  detail?: string; observedAt: string;
};
type Reader = (key: string, fetchImpl: typeof fetch) => Promise<{ amount: number; currency: "USD" | "RUB" | "credits"; detail?: string }>;
type Source = { id: string; label: string; keys: string[]; read?: Reader; note?: string };

const number = (value: unknown, what: string): number => {
  const parsed = typeof value === "string" && value.trim() ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) throw new Error(`${what}: в ответе нет числа`);
  return parsed;
};
async function json(fetchImpl: typeof fetch, url: string, key: string): Promise<Record<string, unknown>> {
  const response = await fetchImpl(url, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json() as Record<string, unknown>;
}

export const PROVIDER_BALANCE_SOURCES: Source[] = [
  { id: "openrouter", label: "OpenRouter", keys: ["OPENROUTER_API_KEY"], read: async (key, f) => {
    const data = (await json(f, "https://openrouter.ai/api/v1/credits", key)).data as Record<string, unknown> | undefined;
    const credits = number(data?.total_credits, "total_credits"), usage = number(data?.total_usage, "total_usage");
    return { amount: Math.round((credits - usage) * 1e4) / 1e4, currency: "USD", detail: `пополнено ${credits} $, израсходовано ${Math.round(usage * 100) / 100} $` };
  } },
  { id: "polza", label: "Polza.ai", keys: ["POLZA_AI_API_KEY", "POLZA_API_KEY"], read: async (key, f) => {
    const body = await json(f, "https://polza.ai/api/v1/balance", key);
    return { amount: Math.round(number(body.available ?? body.amount, "amount") * 100) / 100, currency: "RUB" };
  } },
  { id: "kie", label: "KIE", keys: ["KIE_API_KEY"], read: async (key, f) => {
    const body = await json(f, "https://api.kie.ai/api/v1/chat/credit", key);
    if (body.code !== 200) throw new Error(String(body.msg ?? `code ${String(body.code)}`));
    return { amount: number(body.data, "data"), currency: "credits" };
  } },
  { id: "openai", label: "OpenAI API", keys: ["OPENAI_API_KEY"], note: "OpenAI не отдаёт остаток по ключу API: смотреть в кабинете platform.openai.com." },
  { id: "replicate", label: "Replicate", keys: ["REPLICATE_API_TOKEN"], note: "У Replicate нет API остатка: оплата по факту, смотреть в кабинете." },
  { id: "gemini", label: "Google Gemini", keys: ["GEMINI_API_KEY"], note: "У Gemini API нет остатка по ключу: оплата через Google Cloud." },
  { id: "gemini_free", label: "Google Gemini · бесплатный канал", keys: ["GEMINI_FREE_API_KEY"], note: "Отдельный проект Google с выключенным биллингом: денежного остатка нет, есть только лимиты бесплатного уровня." },
  { id: "minimax", label: "MiniMax", keys: ["MINIMAX_API_KEY"], note: "Чтение остатка MiniMax не подключено." },
  { id: "rutronix", label: "Rutronix", keys: ["RUTRONIX_API_KEY"], note: "Чтение остатка Rutronix не подключено." },
  { id: "jev", label: "JEV", keys: ["JEV_API_KEY"], note: "Чтение остатка JEV не подключено." }
];

const CACHE_MS = 5 * 60_000;
let cache: { at: number; value: ProviderBalance[] } | undefined;

export async function readProviderBalances(options: { fetchImpl?: typeof fetch; env?: Record<string, string | undefined>; now?: () => number; force?: boolean; sources?: Source[] } = {}): Promise<ProviderBalance[]> {
  const now = options.now?.() ?? Date.now(), injected = Boolean(options.fetchImpl || options.env || options.sources);
  if (!injected && !options.force && cache && now - cache.at < CACHE_MS) return cache.value;
  const env = options.env ?? process.env, fetchImpl = options.fetchImpl ?? fetch, observedAt = new Date(now).toISOString();
  const value = await Promise.all((options.sources ?? PROVIDER_BALANCE_SOURCES).map(async (source): Promise<ProviderBalance> => {
    const key = source.keys.map(name => env[name]?.trim()).find(Boolean);
    const base = { id: source.id, label: source.label, configured: Boolean(key), observedAt };
    if (!key) return { ...base, state: "not_configured", detail: `Ключ ${source.keys[0]} не задан в .env.` };
    if (!source.read) return { ...base, state: "not_reported", detail: source.note };
    try { return { ...base, state: "ok", ...(await source.read(key, fetchImpl)) }; }
    // The message may quote a provider reply; a key never appears in it because only the status is kept.
    catch (error) { return { ...base, state: "error", detail: `Остаток не прочитан: ${error instanceof Error ? error.message.slice(0, 160) : "ошибка сети"}` }; }
  }));
  if (!injected) cache = { at: now, value };
  return value;
}
