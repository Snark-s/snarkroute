import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRegistry } from "./agents";
import { AgentOpsStore } from "./store";
import { MONEY_RULES, MoneyEnvelopeService, periodStart } from "./money";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "money-")); dirs.push(dir);
  let now = Date.parse("2026-11-10T08:00:00Z");
  const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 3) });
  const money = new MoneyEnvelopeService({ store: new AgentOpsStore(dir), now: () => now });
  return { money, owner: registry.owner("test"), tove: registry.mcpClient("tove"), buzha: registry.app("buzha", "Бужа"), advance: (ms: number) => { now += ms; } };
}

describe("E4: one money envelope", () => {
  it("is 0 ₽ until the owner sets a limit: every spend is needs_money, and the four old rules are listed", async () => {
    const f = await fixture();
    expect(await f.money.reserve(f.buzha, { key: "fl:paid-response", amount: 150, purpose: "Платный отклик FL.ru" })).toMatchObject({ granted: false, ownerReason: "needs_money" });
    const status = await f.money.status(f.owner);
    expect(status).toMatchObject({ limit: 0, spent: 0, reserved: 0, remaining: 0 });
    expect(MONEY_RULES.map(r => r.id)).toEqual(["snarkroute.models", "snarkbridge.payments", "tove.spend", "buzha.budget"]);
  });

  it("only the owner sets the limit; agents spend inside it without asking, idempotently, and settle after", async () => {
    const f = await fixture();
    await expect(f.money.setLimit(f.tove, { limit: 1000 })).rejects.toThrow(/владелец/);
    await f.money.setLimit(f.owner, { limit: 1000, period: "month" });
    const first = await f.money.reserve(f.tove, { key: "etsy:listing:1", amount: 400, purpose: "Публикация товара" });
    expect(first.granted).toBe(true);
    expect((await f.money.reserve(f.tove, { key: "etsy:listing:1", amount: 400, purpose: "Публикация товара" })).reservation!.id).toBe(first.reservation!.id);
    expect((await f.money.reserve(f.buzha, { key: "b:1", amount: 700, purpose: "Сверх" })).ownerReason).toBe("needs_money");
    await expect(f.money.settle(f.buzha, { id: first.reservation!.id, outcome: "spent" })).rejects.toThrow(/Чужая/);
    const settled = await f.money.settle(f.tove, { id: first.reservation!.id, outcome: "spent", actual: 350 });
    expect(settled.envelope).toMatchObject({ spent: 350, reserved: 0, remaining: 650 });
    expect((await f.money.reserve(f.buzha, { key: "b:2", amount: 600, purpose: "В пределах" })).granted).toBe(true);
    expect((await f.money.status(f.buzha)).reservations.map(r => r.agentId)).toEqual([f.buzha.id]);
  });

  it("starts a new Moscow period and a released reservation frees the amount", async () => {
    const f = await fixture();
    expect(new Date(periodStart("month", Date.parse("2026-11-30T22:30:00Z"))).toISOString()).toBe("2026-11-30T21:00:00.000Z"); // 1 Dec 00:30 MSK
    expect(new Date(periodStart("week", Date.parse("2026-11-10T08:00:00Z"))).toISOString()).toBe("2026-11-08T21:00:00.000Z"); // Monday 9 Nov MSK
    await f.money.setLimit(f.owner, { limit: 100 });
    const r = await f.money.reserve(f.tove, { key: "a", amount: 100, purpose: "x" });
    expect((await f.money.reserve(f.tove, { key: "b", amount: 1, purpose: "x" })).granted).toBe(false);
    await f.money.settle(f.tove, { id: r.reservation!.id, outcome: "released" });
    expect((await f.money.reserve(f.tove, { key: "b", amount: 1, purpose: "x" })).granted).toBe(true);
    f.advance(40 * 24 * 60 * 60_000);
    expect(await f.money.status(f.owner)).toMatchObject({ spent: 0, reserved: 0, remaining: 100 });
  });
});
