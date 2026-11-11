import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRegistry } from "./agents";
import { AgentOpsStore } from "./store";
import { ProviderSpendService, weekStart } from "./provider-spend";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "spend-")); dirs.push(dir);
  let now = Date.parse("2026-11-11T09:00:00Z"); // Wednesday
  const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 4) });
  const spend = new ProviderSpendService({ store: new AgentOpsStore(dir), now: () => now, rubPerUsd: () => 100 });
  return { spend, owner: registry.owner("test"), agent: registry.mcpClient("agent"), advance: (ms: number) => { now += ms; } };
}

describe("D-17: weekly limits of paid API providers", () => {
  it("the week starts on Monday 00:00 Moscow time", () => {
    expect(new Date(weekStart(Date.parse("2026-11-11T09:00:00Z"))).toISOString()).toBe("2026-11-08T21:00:00.000Z");
    expect(new Date(weekStart(Date.parse("2026-11-08T20:59:00Z"))).toISOString()).toBe("2026-11-01T21:00:00.000Z");
  });
  it("only the owner sets a limit", async () => {
    const f = await fixture();
    await expect(f.spend.setLimit(f.agent, "openrouter", { amount: 5, currency: "USD" })).rejects.toMatchObject({ code: "OWNER_ONLY" });
    await expect(f.spend.setLimit(f.owner, "openrouter", { amount: -1, currency: "USD" })).rejects.toMatchObject({ code: "BAD_AMOUNT" });
    await expect(f.spend.setLimit(f.owner, "openrouter", { amount: 5, currency: "EUR" })).rejects.toMatchObject({ code: "BAD_CURRENCY" });
    expect((await f.spend.setLimit(f.owner, "polza", { amount: 300, currency: "RUB" })).limitUsd).toBe(3);
  });
  it("no limit means no paid call, and an unknown price is refused", async () => {
    const f = await fixture();
    expect(await f.spend.reserve("openrouter", 0.01, { purpose: "t" })).toMatchObject({ granted: false, reason: expect.stringMatching(/не задан недельный лимит/) });
    await f.spend.setLimit(f.owner, "openrouter", { amount: 1, currency: "USD" });
    expect(await f.spend.reserve("openrouter", undefined, { purpose: "t" })).toMatchObject({ granted: false, reason: expect.stringMatching(/неизвестна/) });
    expect(await f.spend.reserve("openrouter", 0, { purpose: "t" })).toMatchObject({ granted: false });
  });
  it("reservations count against the limit until settled; a release frees them", async () => {
    const f = await fixture();
    await f.spend.setLimit(f.owner, "openrouter", { amount: 1, currency: "USD" });
    const first = await f.spend.reserve("openrouter", 0.6, { purpose: "a" });
    expect(first.granted).toBe(true);
    expect(await f.spend.reserve("openrouter", 0.6, { purpose: "b" })).toMatchObject({ granted: false, reason: expect.stringMatching(/осталось 0\.4000/) });
    await f.spend.settle(first.id!, "released");
    const second = await f.spend.reserve("openrouter", 0.6, { purpose: "b" });
    await f.spend.settle(second.id!, "spent", 0.25);
    expect((await f.spend.status(["openrouter"])).providers[0]).toMatchObject({ limitUsd: 1, spentUsd: 0.25, reservedUsd: 0, remainingUsd: 0.75 });
    // A settled entry is final: a late duplicate settle changes nothing.
    await f.spend.settle(second.id!, "released");
    expect(await f.spend.remainingUsd("openrouter")).toBe(0.75);
  });
  it("a provider's limit is its own, and a new week starts from zero", async () => {
    const f = await fixture();
    await f.spend.setLimit(f.owner, "openrouter", { amount: 1, currency: "USD" });
    await f.spend.setLimit(f.owner, "polza", { amount: 50, currency: "RUB" });
    const spent = await f.spend.reserve("openrouter", 1, { purpose: "a" });
    await f.spend.settle(spent.id!, "spent");
    expect(await f.spend.remainingUsd("openrouter")).toBe(0);
    expect(await f.spend.remainingUsd("polza")).toBe(0.5);
    f.advance(6 * 24 * 60 * 60_000); // next Tuesday
    expect(await f.spend.remainingUsd("openrouter")).toBe(1);
  });
});
