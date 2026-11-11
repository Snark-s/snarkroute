import { randomUUID } from "node:crypto";
import type { AgentOpsStore } from "./store";
import { AgentOpsError } from "./tasks";
import type { AgentIdentity } from "./types";

/**
 * D-17: weekly spend limits per paid API provider, set by the owner in the Workshop (System → «Деньги провайдеров»).
 * They bound the paid model calls of the escalation ladder's upper rungs and nothing else: purchases by Tove and
 * the Factory stay in the «Решения» №41 envelope (money.ts), which this module neither reads nor changes.
 *
 * Fail closed: a provider without a limit has limit 0; a call whose price is unknown is refused. A spend is
 * reserved before the call and settled with the actual amount (or the estimate when the provider reports none).
 */
export type SpendCurrency = "USD" | "RUB";
export type ProviderLimit = { amount: number; currency: SpendCurrency; setAt: string };
export type SpendEntry = { id: string; provider: string; usd: number; state: "reserved" | "spent" | "released"; at: string; settledAt?: string; agentId?: string; taskId?: string; purpose: string };
export type ProviderSpendState = { limits: Record<string, ProviderLimit>; entries: SpendEntry[] };
export type ProviderWeek = { provider: string; limit: ProviderLimit | null; limitUsd: number; spentUsd: number; reservedUsd: number; remainingUsd: number };

const EMPTY: ProviderSpendState = { limits: {}, entries: [] };
const MOSCOW_OFFSET_MS = 3 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const round = (value: number) => Math.round(value * 1e6) / 1e6;

/** Monday 00:00 Europe/Moscow of the week that contains `at`. */
export function weekStart(at: number): number {
  const m = new Date(at + MOSCOW_OFFSET_MS);
  const today = Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), m.getUTCDate()) - MOSCOW_OFFSET_MS;
  return today - ((m.getUTCDay() + 6) % 7) * DAY_MS;
}

export class ProviderSpendService {
  constructor(private readonly deps: { store: AgentOpsStore; now?: () => number; rubPerUsd?: () => number }) {}
  private now() { return this.deps.now?.() ?? Date.now(); }
  private rate() { const rate = this.deps.rubPerUsd?.(); return rate && rate > 0 ? rate : 100; }
  private read() { return this.deps.store.readState<ProviderSpendState>("provider-spend", EMPTY); }
  private toUsd(limit: ProviderLimit | undefined) { return !limit ? 0 : limit.currency === "USD" ? limit.amount : limit.amount / this.rate(); }
  private week(state: ProviderSpendState, provider: string): ProviderWeek {
    const start = weekStart(this.now());
    const current = (state.entries ?? []).filter(entry => entry.provider === provider && Date.parse(entry.at) >= start);
    const spentUsd = round(current.filter(e => e.state === "spent").reduce((s, e) => s + e.usd, 0));
    const reservedUsd = round(current.filter(e => e.state === "reserved").reduce((s, e) => s + e.usd, 0));
    const limit = state.limits?.[provider] ?? null, limitUsd = round(this.toUsd(limit ?? undefined));
    return { provider, limit, limitUsd, spentUsd, reservedUsd, remainingUsd: round(Math.max(0, limitUsd - spentUsd - reservedUsd)) };
  }

  async status(providers: string[] = []): Promise<{ weekStart: string; rubPerUsd: number; providers: ProviderWeek[] }> {
    const state = await this.read();
    const ids = [...new Set([...providers, ...Object.keys(state.limits ?? {})])];
    return { weekStart: new Date(weekStart(this.now())).toISOString(), rubPerUsd: this.rate(), providers: ids.map(id => this.week(state, id)) };
  }

  /** How much of this provider's week is still free; 0 without a limit. */
  async remainingUsd(provider: string): Promise<number> { return this.week(await this.read(), provider).remainingUsd; }

  async setLimit(identity: AgentIdentity, provider: string, input: { amount?: unknown; currency?: unknown }): Promise<ProviderWeek> {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Недельный лимит провайдера задаёт только владелец.", {}, 403);
    const amount = Number(input.amount), currency = String(input.currency ?? "USD").toUpperCase();
    if (!/^[a-z0-9_.-]{1,64}$/i.test(provider)) throw new AgentOpsError("BAD_PROVIDER", "Некорректный провайдер.", {}, 400);
    if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000) throw new AgentOpsError("BAD_AMOUNT", "Лимит — неотрицательная сумма за неделю.", {}, 400);
    if (currency !== "USD" && currency !== "RUB") throw new AgentOpsError("BAD_CURRENCY", "Валюта лимита: USD или RUB.", {}, 400);
    let result!: ProviderSpendState;
    await this.deps.store.updateState<ProviderSpendState>("provider-spend", EMPTY, value => (result = {
      entries: value.entries ?? [], limits: { ...(value.limits ?? {}), [provider]: { amount, currency: currency as SpendCurrency, setAt: new Date(this.now()).toISOString() } } }));
    return this.week(result, provider);
  }

  /** Reserve before the paid call. An unknown or non-positive price is refused, never guessed. */
  async reserve(provider: string, usd: number | undefined, meta: { purpose: string; agentId?: string; taskId?: string }): Promise<{ granted: boolean; id?: string; reason?: string }> {
    if (usd === undefined || !Number.isFinite(usd) || usd <= 0) return { granted: false, reason: `Цена вызова ${provider} неизвестна: платный вызов без оценки не выполняется.` };
    let outcome: { granted: boolean; id?: string; reason?: string } = { granted: false };
    await this.deps.store.updateState<ProviderSpendState>("provider-spend", EMPTY, value => {
      const state = { limits: value.limits ?? {}, entries: value.entries ?? [] }, week = this.week(state, provider);
      if (!week.limit) { outcome = { granted: false, reason: `Для ${provider} не задан недельный лимит (Мастерская → Система → Деньги провайдеров).` }; return state; }
      if (usd > week.remainingUsd) { outcome = { granted: false, reason: `Недельный лимит ${provider}: осталось ${week.remainingUsd.toFixed(4)} $ из ${week.limitUsd.toFixed(2)} $, нужно ${usd.toFixed(4)} $.` }; return state; }
      const entry: SpendEntry = { id: randomUUID(), provider, usd: round(usd), state: "reserved", at: new Date(this.now()).toISOString(), purpose: meta.purpose.slice(0, 300), ...(meta.agentId ? { agentId: meta.agentId } : {}), ...(meta.taskId ? { taskId: meta.taskId } : {}) };
      outcome = { granted: true, id: entry.id };
      return { ...state, entries: [...state.entries, entry].slice(-5000) };
    });
    return outcome;
  }

  /** `actualUsd` undefined keeps the estimate (the provider reported no cost); `released` frees the reservation. */
  async settle(id: string, outcome: "spent" | "released", actualUsd?: number): Promise<void> {
    await this.deps.store.updateState<ProviderSpendState>("provider-spend", EMPTY, value => ({ limits: value.limits ?? {}, entries: (value.entries ?? []).map(entry => entry.id !== id || entry.state !== "reserved" ? entry
      : { ...entry, state: outcome, settledAt: new Date(this.now()).toISOString(), ...(outcome === "spent" && actualUsd !== undefined && Number.isFinite(actualUsd) && actualUsd >= 0 ? { usd: round(actualUsd) } : {}) }) }));
  }
}
