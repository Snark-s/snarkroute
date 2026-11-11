import { randomUUID } from "node:crypto";
import type { AgentOpsStore } from "./store";
import { AgentOpsError } from "./tasks";
import type { AgentIdentity } from "./types";

/**
 * E4/E5: one money envelope per period for all agents (R-04: agents do not ask approval for every spend; they
 * share one limit set by the owner and distribute it themselves). A spend is reserved BEFORE it happens, with an
 * idempotency key, and settled with the actual amount or released after. Above the limit the answer is
 * needs_money (D-03), never a silent overdraft.
 *
 * There is exactly one limit: the owner's answer to «Решения» №41 (column F), the same cell Tove's envelope
 * already reads (D-10: built in, not reinvented). Nothing here sets a second limit. Tove keeps its own ledger for
 * Tove and Factory spending; this envelope counts Tove's period total (minus the part Tove got from this envelope)
 * and publishes its own reservations at /api/budget, which Tove adds to its total. Unreadable or ambiguous
 * decision text fails closed: limit 0, every reservation is needs_money.
 *
 * The envelope grants no new capability: paid model routing stays off and SnarkBridge still refuses payment pages
 * without the owner; it only answers "may this agent spend this amount now".
 */
export type MoneyReservation = { id: string; key: string; agentId: string; taskId?: string; amount: number; purpose: string; state: "reserved" | "spent" | "released"; at: string; settledAt?: string; actual?: number; note?: string };
export type MoneyEnvelope = { currency: "RUB"; reservations: MoneyReservation[] };
export type MoneyRule = { id: string; where: string; rule: string; relation: string };
export type OwnerLimit = { amount: number; currency: "RUB" | "USD"; period: "day" | "week" | "month"; periodDays: number; raw: string };
/** The owner's decision cell as read from the «Решения» sheet. */
export type OwnerDecision = { raw: string; date?: string };
/** Tove's published envelope (GET :4890/api/budget), already restricted to its current window. */
export type ToveLedger = {
  valid: boolean; limit: number; period: string; periodDays: number; currency: string;
  spentPeriod: number; fromWorkshop: number; rubPerUsd: number; window?: { start: string; end?: string | null };
};

export const OWNER_LIMIT_ROW = "41";
export const DECISION_GRACE_MS = 15 * 60_000;

/** The four money rules that existed before E, and how each relates to the envelope. */
export const MONEY_RULES: MoneyRule[] = [
  { id: "snarkroute.models", where: "SnarkRoute agent-ops, Model Gateway routing", rule: "Агентские модельные вызовы без платных API (allowPaid:false, providerCost 0)", relation: "остаётся для обычной работы; по D-17 платные модели разрешены только на двух верхних ступенях лестницы эскалации в недельном лимите провайдера (provider-spend.ts), вне этого конверта" },
  { id: "snarkbridge.payments", where: "SnarkBridge browser_policy guard", rule: "Страницы оплаты, покупки и платные отклики всегда требуют владельца", relation: "остаётся защитой: резерв в конверте не даёт права нажать «Оплатить»" },
  { id: "tove.envelope", where: "Y:\\Приложения\\Tove\\tove\\budget.py", rule: "Шорёк и Фабрика тратят из лимита «Решения» №41 со своим журналом и распределением по приоритетам", relation: "тот же лимит и то же окно; конверт Мастерской учитывает траты Шорька, Шорёк — резервы Мастерской (/api/budget)" },
  { id: "buzha.budget", where: "D-13, docs/buzha-social-isolation.md", rule: "Социальный контур Бужи выключен; его траты не утверждены", relation: "рабочие траты Бужи — через этот конверт; социальный контур не включается конвертом" }
];

const MOSCOW_OFFSET_MS = 3 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const NUMBER_WORDS: Record<string, number> = { один: 1, одна: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9, десять: 10 };

/** "500р на два дня", "3000 ₽ в месяц", "50$ на неделю". A missing currency or period is invalid, never a guess. */
export function parseOwnerLimit(text: string): OwnerLimit | undefined {
  const raw = String(text ?? "").trim();
  if (!raw || raw.length > 200) return undefined;
  const lower = raw.toLowerCase().replace(/\u00a0/g, " ");
  const money = lower.match(/(\$|usd)?\s*(\d[\d ]*(?:[.,]\d+)?)\s*(₽|руб\w*|rub|rur|р\b|р(?=\s|$|\/)|\$|usd|долл\w*)?/);
  if (!money) return undefined;
  const marker = money[3] ?? money[1];
  if (!marker) return undefined;
  const currency = /\$|usd|долл/.test(marker) ? "USD" : "RUB";
  const amount = Number(money[2].replace(/ /g, "").replace(",", "."));
  if (!Number.isFinite(amount) || amount < 0 || amount > 10_000_000) return undefined;
  const count = lower.match(/(\d+|один|одна|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять)\s+(дн\S*|сут\S*|day\S*)/);
  let period: OwnerLimit["period"] | undefined, periodDays = 1;
  if (count) { period = "day"; periodDays = /^\d+$/.test(count[1]) ? Number(count[1]) : NUMBER_WORDS[count[1]]; }
  else if (/недел|\bweek/.test(lower)) period = "week";
  else if (/месяц|(^|[^а-яё])мес([^а-яё]|$)|\bmonth/.test(lower)) period = "month";
  // \b does not see Cyrillic letters as word characters, so Russian words get explicit edges.
  else if (/(^|[^а-яё])(день|сутки)([^а-яё]|$)|\bday\b|\bdaily\b/.test(lower)) period = "day";
  if (!period || !(periodDays >= 1 && periodDays <= 31)) return undefined;
  return { amount, currency, period, periodDays, raw };
}

/** The current window when Tove's is not available: Moscow week/month, or N days counted from the answer date. */
export function ownWindow(limit: OwnerLimit, at: number, answerDate?: string): { start: number; end?: number } {
  const m = new Date(at + MOSCOW_OFFSET_MS);
  const today = Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), m.getUTCDate()) - MOSCOW_OFFSET_MS;
  if (limit.period === "month") return { start: Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), 1) - MOSCOW_OFFSET_MS };
  if (limit.period === "week") return { start: today - ((m.getUTCDay() + 6) % 7) * DAY_MS };
  if (limit.periodDays <= 1) return { start: today, end: today + DAY_MS };
  const anchor = parseDate(answerDate);
  if (anchor === undefined || anchor > today) return { start: today, end: today + limit.periodDays * DAY_MS };
  const start = anchor + Math.floor((today - anchor) / (limit.periodDays * DAY_MS)) * limit.periodDays * DAY_MS;
  return { start, end: start + limit.periodDays * DAY_MS };
}

function parseDate(value?: string): number | undefined {
  const text = String(value ?? "").trim();
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/), ru = text.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  const parts = iso ? [Number(iso[1]), Number(iso[2]), Number(iso[3])] : ru ? [Number(ru[3]), Number(ru[2]), Number(ru[1])] : undefined;
  return parts ? Date.UTC(parts[0], parts[1] - 1, parts[2]) - MOSCOW_OFFSET_MS : undefined;
}

export class MoneyEnvelopeService {
  constructor(private readonly deps: {
    store: AgentOpsStore; now?: () => number;
    /** «Решения» №41 as the owner answered it; undefined when the sheet cannot be read. */
    ownerDecision?: () => Promise<OwnerDecision | undefined>;
    /** Tove's envelope; undefined when Tove is down (its spending is then unknown and the envelope fails closed). */
    toveLedger?: () => Promise<ToveLedger | undefined>;
  }) {}
  /** The last successful read of «Решения» №41: a brief Sheets outage must not turn every spend into needs_money. */
  private lastDecision?: { value: OwnerDecision; at: number };
  private now() { return this.deps.now?.() ?? Date.now(); }
  private async decision(): Promise<{ value?: OwnerDecision; stale?: boolean }> {
    if (!this.deps.ownerDecision) return {};
    const value = await this.deps.ownerDecision().catch(() => undefined);
    if (value) { this.lastDecision = { value, at: this.now() }; return { value }; }
    if (this.lastDecision && this.now() - this.lastDecision.at <= DECISION_GRACE_MS) return { value: this.lastDecision.value, stale: true };
    return {};
  }
  private read() { return this.deps.store.readState<MoneyEnvelope>("money-envelope", { currency: "RUB", reservations: [] }); }
  private async write(update: (value: MoneyEnvelope) => MoneyEnvelope) {
    let result!: MoneyEnvelope;
    await this.deps.store.updateState<MoneyEnvelope>("money-envelope", { currency: "RUB", reservations: [] }, value => (result = update({ currency: "RUB", reservations: value.reservations ?? [] })));
    return result;
  }

  /** The limit, window and what others already spent in it. Every doubt resolves to limit 0. */
  private async frame() {
    const [read, tove] = await Promise.all([this.decision(), this.deps.toveLedger?.().catch(() => undefined)]);
    const decision = read.value;
    const parsed = decision ? parseOwnerLimit(decision.raw) : undefined;
    const problems: string[] = [];
    const notes: string[] = read.stale ? ["реестр «Решения» временно не читается: взято последнее чтение не старше 15 минут"] : [];
    if (!this.deps.ownerDecision) problems.push("решение «Решения» №41 не подключено");
    else if (!decision) problems.push("реестр «Решения» сейчас не читается");
    else if (!parsed) problems.push(`ответ в «Решения» №41 непонятен или пуст («${decision.raw.slice(0, 80)}»): нужна сумма, валюта и период`);
    if (this.deps.toveLedger && !tove) problems.push("журнал Шорька недоступен: его траты в периоде неизвестны");
    const rubPerUsd = tove?.rubPerUsd && tove.rubPerUsd > 0 ? tove.rubPerUsd : 100;
    const limitRub = parsed ? Math.round((parsed.currency === "USD" ? parsed.amount * rubPerUsd : parsed.amount) * 100) / 100 : 0;
    if (parsed && tove?.valid && (Math.abs(tove.limit - limitRub) > 0.01 || tove.period !== parsed.period || (tove.periodDays || 1) !== parsed.periodDays || tove.currency.toUpperCase() !== "RUB"))
      problems.push(`Шорёк прочитал №41 иначе (${tove.limit} ${tove.currency} за ${tove.period}×${tove.periodDays}): до сверки трат нет`);
    const toveWindow = tove?.window?.start && Number.isFinite(Date.parse(tove.window.start)) ? { start: Date.parse(tove.window.start), end: tove.window.end ? Date.parse(tove.window.end) : undefined } : undefined;
    const window = parsed ? (toveWindow ?? ownWindow(parsed, this.now(), decision?.date)) : { start: this.now() };
    const toveOwn = tove ? Math.max(0, tove.spentPeriod - tove.fromWorkshop * rubPerUsd) : 0;
    return { parsed, raw: decision?.raw ?? null, limit: problems.length ? 0 : limitRub, nominalLimit: limitRub, problems, notes, window, toveOwn, rubPerUsd, windowSource: toveWindow ? "tove" : "workshop" };
  }

  private inWindow(r: MoneyReservation, window: { start: number; end?: number }) {
    const at = Date.parse(r.at); return at >= window.start && (window.end === undefined || at < window.end);
  }
  private used(reservations: MoneyReservation[]) {
    return reservations.reduce((s, r) => s + (r.state === "spent" ? r.actual ?? r.amount : r.state === "reserved" ? r.amount : 0), 0);
  }

  async status(identity?: AgentIdentity) {
    const [envelope, frame] = await Promise.all([this.read(), this.frame()]);
    const current = envelope.reservations.filter(r => this.inWindow(r, frame.window));
    const spent = current.filter(r => r.state === "spent").reduce((s, r) => s + (r.actual ?? r.amount), 0);
    const reserved = current.filter(r => r.state === "reserved").reduce((s, r) => s + r.amount, 0);
    const visible = !identity || identity.kind === "owner" ? current : current.filter(r => r.agentId === identity.id);
    const total = spent + reserved + frame.toveOwn;
    return {
      currency: "RUB" as const, source: { sheet: "Решения", row: Number(OWNER_LIMIT_ROW), column: "F", raw: frame.raw },
      period: frame.parsed ? { kind: frame.parsed.period, days: frame.parsed.periodDays } : null,
      periodStart: new Date(frame.window.start).toISOString(), periodEnd: frame.window.end ? new Date(frame.window.end).toISOString() : null, windowSource: frame.windowSource,
      limit: frame.limit, nominalLimit: frame.nominalLimit, spent, reserved, spentByTove: frame.toveOwn, remaining: Math.max(0, frame.limit - total),
      reservations: visible.slice(-100), rules: MONEY_RULES,
      note: frame.problems.length ? `Траты закрыты: ${frame.problems.join("; ")}.` : ["Лимит — ответ владельца в «Решения» №41; распределяют агенты сами (R-04).", ...frame.notes].join(" ")
    };
  }

  /** The limit has one source: the owner's answer to «Решения» №41. A second setter would be a second envelope. */
  async setLimit(_identity: AgentIdentity, _input: unknown): Promise<never> {
    throw new AgentOpsError("ONE_SOURCE", "Лимит задаётся только ответом владельца в листе «Решения» №41 (колонка F), его же читает Шорёк. Второго места для суммы нет.", {}, 409);
  }

  /** What this envelope's agents hold in the current window, for Tove's total (it reads spent_usd). */
  async published() {
    const [envelope, frame] = await Promise.all([this.read(), this.frame()]);
    const used = this.used(envelope.reservations.filter(r => this.inWindow(r, frame.window)));
    return { ok: true, source: "workshop-envelope", currency: "RUB", spent_rub: used, spent_usd: Math.round(used / frame.rubPerUsd * 1e6) / 1e6,
      periodStart: new Date(frame.window.start).toISOString(), note: "Резервы и траты агентов Мастерской вне Шорька; суммы без детализации." };
  }

  /** Reserve before spending. The same key returns the same reservation (a retried call never spends twice). */
  async reserve(identity: AgentIdentity, input: { key: unknown; amount: unknown; purpose: unknown; taskId?: unknown }) {
    if (identity.kind === "anonymous") throw new AgentOpsError("IDENTITY_REQUIRED", "Нужна идентификация агента.", {}, 401);
    const key = String(input.key ?? "").trim(), amount = Number(input.amount), purpose = String(input.purpose ?? "").trim();
    if (!/^[\w.:-]{1,200}$/.test(key)) throw new AgentOpsError("BAD_KEY", "key — ключ идемпотентности до 200 символов [A-Za-z0-9_.:-].", {}, 400);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) throw new AgentOpsError("BAD_AMOUNT", "amount — положительная сумма в рублях.", {}, 400);
    if (!purpose || purpose.length > 500) throw new AgentOpsError("BAD_PURPOSE", "purpose — на что тратится, до 500 символов.", {}, 400);
    const frame = await this.frame();
    let outcome: { granted: boolean; reservation?: MoneyReservation; ownerReason?: "needs_money"; reason?: string } = { granted: false };
    await this.write(value => {
      const existing = value.reservations.find(r => r.key === key && r.agentId === identity.id);
      if (existing) { outcome = { granted: existing.state !== "released", reservation: existing, reason: "та же резервация по ключу" }; return value; }
      const used = this.used(value.reservations.filter(r => this.inWindow(r, frame.window))) + frame.toveOwn;
      if (used + amount > frame.limit) {
        const why = frame.problems.length ? ` Траты закрыты: ${frame.problems.join("; ")}.` : "";
        outcome = { granted: false, ownerReason: "needs_money", reason: `Сверх конверта: занято ${Math.round(used * 100) / 100} из ${frame.limit} ₽ за период, запрошено ${amount} ₽ (${purpose}).${why}` };
        return value;
      }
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
