import { randomUUID } from "node:crypto";
import type { AgentOpsStore } from "./store";
import { AgentOpsError } from "./tasks";
import type { AgentIdentity } from "./types";

/**
 * E4/E5: one money envelope per period for all agents (R-04: agents do not ask approval for every spend; they
 * share one limit set by the owner and distribute it themselves). A spend is reserved BEFORE it happens, with an
 * idempotency key, and settled with the actual amount or released after. Above the limit the answer is
 * needs_money (D-03), never a silent overdraft. The default limit is 0: until the owner sets one, nothing changes.
 * The envelope grants no new capability: paid model routing stays off and SnarkBridge still refuses payment pages
 * without the owner; it only answers "may this agent spend this amount now".
 */
export type MoneyReservation = { id: string; key: string; agentId: string; taskId?: string; amount: number; purpose: string; state: "reserved" | "spent" | "released"; at: string; settledAt?: string; actual?: number; note?: string };
export type MoneyEnvelope = { currency: "RUB"; period: "week" | "month"; limit: number; setBy?: string; setAt?: string; reservations: MoneyReservation[] };
export type MoneyRule = { id: string; where: string; rule: string; relation: string };

/** The four money rules that existed before E, and how each relates to the envelope. */
export const MONEY_RULES: MoneyRule[] = [
  { id: "snarkroute.models", where: "SnarkRoute agent-ops, Model Gateway routing", rule: "Агентские модельные вызовы без платных API (allowPaid:false, providerCost 0)", relation: "остаётся; включение платных моделей — отдельное решение владельца, и тогда их стоимость резервируется в конверте" },
  { id: "snarkbridge.payments", where: "SnarkBridge browser_policy guard", rule: "Страницы оплаты, покупки и платные отклики всегда требуют владельца", relation: "остаётся защитой: резерв в конверте не даёт права нажать «Оплатить»" },
  { id: "tove.spend", where: "Y:\\Приложения\\Tove\\docs\\PERMISSIONS.md", rule: "Собственные spend-права Шорька: до 2 трат и 0,10 USD в день", relation: "до переноса Шорёк резервирует и в своём журнале, и в конверте; переносится его собственным изменением" },
  { id: "buzha.budget", where: "D-13, docs/buzha-social-isolation.md", rule: "Траты Бужи по умолчанию 0 ₽; социальный контур выключен", relation: "соблюдается конвертом: при лимите 0 любой резерв отвечает needs_money" }
];

const MOSCOW_OFFSET_MS = 3 * 60 * 60_000;
export function periodStart(period: MoneyEnvelope["period"], at: number): number {
  const m = new Date(at + MOSCOW_OFFSET_MS);
  if (period === "month") return Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), 1) - MOSCOW_OFFSET_MS;
  const day = (m.getUTCDay() + 6) % 7; // Monday = 0
  return Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), m.getUTCDate() - day) - MOSCOW_OFFSET_MS;
}


export class MoneyEnvelopeService {
  constructor(private readonly deps: { store: AgentOpsStore; now?: () => number }) {}
  private now() { return this.deps.now?.() ?? Date.now(); }
  private read() { return this.deps.store.readState<MoneyEnvelope>("money-envelope", { currency: "RUB", period: "month", limit: 0, reservations: [] }); }
  private async write(update: (value: MoneyEnvelope) => MoneyEnvelope) {
    let result!: MoneyEnvelope;
    await this.deps.store.updateState<MoneyEnvelope>("money-envelope", { currency: "RUB", period: "month", limit: 0, reservations: [] }, value => (result = update(value)));
    return result;
  }

  async status(identity?: AgentIdentity) {
    const envelope = await this.read(), since = periodStart(envelope.period, this.now());
    const current = envelope.reservations.filter(r => Date.parse(r.at) >= since);
    const spent = current.filter(r => r.state === "spent").reduce((s, r) => s + (r.actual ?? r.amount), 0), reserved = current.filter(r => r.state === "reserved").reduce((s, r) => s + r.amount, 0);
    const visible = !identity || identity.kind === "owner" ? current : current.filter(r => r.agentId === identity.id);
    return { currency: envelope.currency, period: envelope.period, periodStart: new Date(since).toISOString(), limit: envelope.limit, spent, reserved, remaining: Math.max(0, envelope.limit - spent - reserved),
      setBy: envelope.setBy ?? null, setAt: envelope.setAt ?? null, reservations: visible.slice(-100), rules: MONEY_RULES,
      note: envelope.limit === 0 ? "Лимит не задан владельцем (0 ₽): любая трата отвечает needs_money." : undefined };
  }

  async setLimit(identity: AgentIdentity, input: { limit: unknown; period?: unknown }) {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Денежный лимит задаёт только владелец.", {}, 403);
    const limit = Number(input.limit);
    if (!Number.isFinite(limit) || limit < 0 || limit > 10_000_000) throw new AgentOpsError("BAD_LIMIT", "Лимит — число рублей от 0 до 10 000 000.", {}, 400);
    if (input.period !== undefined && !["week", "month"].includes(String(input.period))) throw new AgentOpsError("BAD_PERIOD", "Период — week или month.", {}, 400);
    await this.write(value => ({ ...value, limit: Math.round(limit * 100) / 100, ...(input.period ? { period: input.period as MoneyEnvelope["period"] } : {}), setBy: identity.id, setAt: new Date(this.now()).toISOString() }));
    return this.status(identity);
  }

  /** Reserve before spending. The same key returns the same reservation (a retried call never spends twice). */
  async reserve(identity: AgentIdentity, input: { key: unknown; amount: unknown; purpose: unknown; taskId?: unknown }) {
    if (identity.kind === "anonymous") throw new AgentOpsError("IDENTITY_REQUIRED", "Нужна идентификация агента.", {}, 401);
    const key = String(input.key ?? "").trim(), amount = Number(input.amount), purpose = String(input.purpose ?? "").trim();
    if (!/^[\w.:-]{1,200}$/.test(key)) throw new AgentOpsError("BAD_KEY", "key — ключ идемпотентности до 200 символов [A-Za-z0-9_.:-].", {}, 400);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) throw new AgentOpsError("BAD_AMOUNT", "amount — положительная сумма в рублях.", {}, 400);
    if (!purpose || purpose.length > 500) throw new AgentOpsError("BAD_PURPOSE", "purpose — на что тратится, до 500 символов.", {}, 400);
    let outcome: { granted: boolean; reservation?: MoneyReservation; ownerReason?: "needs_money"; reason?: string } = { granted: false };
    await this.write(value => {
      const existing = value.reservations.find(r => r.key === key && r.agentId === identity.id);
      if (existing) { outcome = { granted: existing.state !== "released", reservation: existing, reason: "та же резервация по ключу" }; return value; }
      const since = periodStart(value.period, this.now()), current = value.reservations.filter(r => Date.parse(r.at) >= since && r.state !== "released");
      const used = current.reduce((s, r) => s + (r.state === "spent" ? r.actual ?? r.amount : r.amount), 0);
      if (used + amount > value.limit) { outcome = { granted: false, ownerReason: "needs_money", reason: `Сверх конверта: занято ${used} из ${value.limit} ₽ за период, запрошено ${amount} ₽ (${purpose}).` }; return value; }
      const reservation: MoneyReservation = { id: randomUUID(), key, agentId: identity.id, ...(typeof input.taskId === "string" ? { taskId: input.taskId.slice(0, 80) } : {}), amount, purpose, state: "reserved", at: new Date(this.now()).toISOString() };
      outcome = { granted: true, reservation };
      return { ...value, reservations: [...value.reservations, reservation].slice(-2000) };
    });
    return outcome;
  }

  async settle(identity: AgentIdentity, input: { id: unknown; outcome: unknown; actual?: unknown; note?: unknown }) {
    const id = String(input.id ?? ""), outcome = String(input.outcome ?? "");
    if (!["spent", "released"].includes(outcome)) throw new AgentOpsError("BAD_OUTCOME", "outcome — spent (с фактической суммой) или released.", {}, 400);
    let result: MoneyReservation | undefined;
    await this.write(value => {
      const found = value.reservations.find(r => r.id === id);
      if (!found) throw new AgentOpsError("NOT_FOUND", "Резервация не найдена.", {}, 404);
      if (found.agentId !== identity.id && identity.kind !== "owner") throw new AgentOpsError("NOT_YOURS", "Чужая резервация.", {}, 403);
      if (found.state !== "reserved") { result = found; return value; }
      const actual = outcome === "spent" ? Number(input.actual ?? found.amount) : undefined;
      if (actual !== undefined && (!Number.isFinite(actual) || actual < 0)) throw new AgentOpsError("BAD_AMOUNT", "actual — фактическая сумма в рублях.", {}, 400);
      result = { ...found, state: outcome as "spent" | "released", settledAt: new Date(this.now()).toISOString(), ...(actual !== undefined ? { actual } : {}), ...(typeof input.note === "string" ? { note: input.note.slice(0, 500) } : {}) };
      return { ...value, reservations: value.reservations.map(r => r.id === id ? result! : r) };
    });
    return { reservation: result, envelope: await this.status(identity) };
  }
}
