import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRegistry } from "./agents";
import { AgentOpsStore } from "./store";
import { MONEY_RULES, MoneyEnvelopeService, ownWindow, parseOwnerLimit, type OwnerDecision, type ToveLedger } from "./money";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
async function fixture(options: { decision?: OwnerDecision | "down"; tove?: Partial<ToveLedger> | "down" | "none" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "money-")); dirs.push(dir);
  let now = Date.parse("2026-11-10T08:00:00Z");
  let decision = options.decision ?? { raw: "1000 ₽ в месяц", date: "2026-11-01" };
  let tove: Partial<ToveLedger> | "down" | "none" = options.tove ?? "none";
  const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 3) });
  const money = new MoneyEnvelopeService({ store: new AgentOpsStore(dir), now: () => now,
    ownerDecision: async () => { if (decision === "down") throw new Error("sheets"); return decision; },
    ...(tove === "none" ? {} : { toveLedger: async () => tove === "down" ? undefined : { valid: true, limit: 1000, period: "month", periodDays: 1, currency: "RUB", spentPeriod: 0, fromWorkshop: 0, rubPerUsd: 100, ...(tove as Partial<ToveLedger>) } }) });
  return { money, owner: registry.owner("test"), tove: registry.mcpClient("tove"), buzha: registry.app("buzha", "Бужа"),
    advance: (ms: number) => { now += ms; }, setDecision: (d: OwnerDecision | "down") => { decision = d; }, setTove: (t: Partial<ToveLedger> | "down") => { tove = t; } };
}

describe("E4: one money envelope — the owner's «Решения» №41", () => {
  it("parses the owner's wording strictly; a missing currency or period is not a limit", () => {
    expect(parseOwnerLimit("500р на два дня")).toMatchObject({ amount: 500, currency: "RUB", period: "day", periodDays: 2 });
    expect(parseOwnerLimit("3 000 ₽ в месяц")).toMatchObject({ amount: 3000, currency: "RUB", period: "month" });
    expect(parseOwnerLimit("50$ на неделю")).toMatchObject({ amount: 50, currency: "USD", period: "week" });
    expect(parseOwnerLimit("1000 руб в сутки")).toMatchObject({ amount: 1000, period: "day", periodDays: 1 });
    for (const vague of ["500", "500 рублей", "в месяц", "", "много"]) expect(parseOwnerLimit(vague)).toBeUndefined();
  });

  it("counts an N-day window from the answer date", () => {
    const limit = parseOwnerLimit("500р на два дня")!;
    const window = ownWindow(limit, Date.parse("2026-11-10T08:00:00Z"), "2026-11-07");
    expect(new Date(window.start).toISOString()).toBe("2026-11-08T21:00:00.000Z"); // 9 Nov MSK: 7–8, 9–10
    expect(new Date(window.end!).toISOString()).toBe("2026-11-10T21:00:00.000Z");
  });

  it("fails closed: an unreadable, empty or vague decision means limit 0 and needs_money; no second setter exists", async () => {
    const f = await fixture({ decision: { raw: "" } });
    expect(await f.money.reserve(f.buzha, { key: "fl:paid", amount: 150, purpose: "Платный отклик" })).toMatchObject({ granted: false, ownerReason: "needs_money" });
    expect((await f.money.status(f.owner)).note).toMatch(/непонятен или пуст/);
    f.setDecision("down");
    expect(await f.money.status(f.owner)).toMatchObject({ limit: 0, remaining: 0 });
    await expect(f.money.setLimit(f.owner, { limit: 1000 })).rejects.toThrow(/«Решения» №41/);
    expect(MONEY_RULES.map(r => r.id)).toEqual(["snarkroute.models", "snarkbridge.payments", "tove.envelope", "buzha.budget"]);
  });

  it("rides out a brief Sheets outage on the last good read for 15 minutes, then closes", async () => {
    const f = await fixture();
    expect((await f.money.status(f.owner)).limit).toBe(1000);
    f.setDecision("down");
    const during = await f.money.status(f.owner);
    expect(during.limit).toBe(1000); expect(during.note).toMatch(/временно не читается/);
    expect((await f.money.reserve(f.buzha, { key: "k", amount: 10, purpose: "x" })).granted).toBe(true);
    f.advance(16 * 60_000);
    expect(await f.money.status(f.owner)).toMatchObject({ limit: 0 });
  });

  it("agents spend inside the owner's limit without asking, idempotently, and settle after", async () => {
    const f = await fixture();
    const first = await f.money.reserve(f.tove, { key: "etsy:listing:1", amount: 400, purpose: "Публикация товара" });
    expect(first.granted).toBe(true);
    expect((await f.money.reserve(f.tove, { key: "etsy:listing:1", amount: 400, purpose: "Публикация товара" })).reservation!.id).toBe(first.reservation!.id);
    expect((await f.money.reserve(f.buzha, { key: "b:1", amount: 700, purpose: "Сверх" })).ownerReason).toBe("needs_money");
    await expect(f.money.settle(f.buzha, { id: first.reservation!.id, outcome: "spent" })).rejects.toThrow(/Чужая/);
    const settled = await f.money.settle(f.tove, { id: first.reservation!.id, outcome: "spent", actual: 350 });
    expect(settled.envelope).toMatchObject({ limit: 1000, spent: 350, reserved: 0, remaining: 650 });
    expect((await f.money.reserve(f.buzha, { key: "b:2", amount: 600, purpose: "В пределах" })).granted).toBe(true);
    expect((await f.money.status(f.buzha)).reservations.map(r => r.agentId)).toEqual([f.buzha.id]);
  });

  it("shares the window with Tove: counts Tove's own spending once and publishes its own for Tove", async () => {
    const f = await fixture({ decision: { raw: "500р на два дня", date: "2026-11-09" },
      tove: { limit: 500, period: "day", periodDays: 2, spentPeriod: 300, fromWorkshop: 1, rubPerUsd: 100, window: { start: "2026-11-09T00:00:00Z", end: "2026-11-11T00:00:00Z" } } });
    // Tove's 300 ₽ include 1 USD = 100 ₽ that came from this envelope: Tove's own part is 200 ₽.
    expect(await f.money.status(f.owner)).toMatchObject({ limit: 500, spentByTove: 200, remaining: 300, windowSource: "tove", periodStart: "2026-11-09T00:00:00.000Z" });
    expect((await f.money.reserve(f.buzha, { key: "a", amount: 301, purpose: "x" })).granted).toBe(false);
    expect((await f.money.reserve(f.buzha, { key: "b", amount: 100, purpose: "x" })).granted).toBe(true);
    expect(await f.money.published()).toMatchObject({ spent_rub: 100, spent_usd: 1 });
    f.setTove({ limit: 900, period: "day", periodDays: 2 }); // Tove read №41 differently: no spending until it agrees
    expect((await f.money.status(f.owner)).limit).toBe(0);
    f.setTove("down");
    expect((await f.money.status(f.owner)).note).toMatch(/Шорька недоступен/);
  });

  it("a released reservation frees the amount and a new period starts clean", async () => {
    const f = await fixture({ decision: { raw: "100 ₽ в месяц" } });
    const r = await f.money.reserve(f.tove, { key: "a", amount: 100, purpose: "x" });
    expect((await f.money.reserve(f.tove, { key: "b", amount: 1, purpose: "x" })).granted).toBe(false);
    await f.money.settle(f.tove, { id: r.reservation!.id, outcome: "released" });
    expect((await f.money.reserve(f.tove, { key: "b", amount: 1, purpose: "x" })).granted).toBe(true);
    f.advance(40 * 24 * 60 * 60_000);
    expect(await f.money.status(f.owner)).toMatchObject({ spent: 0, reserved: 0, remaining: 100 });
  });
});
