import { describe, expect, it, vi } from "vitest";
import { QuotaLedger } from "./quota-ledger";

const at = Date.parse("2026-11-09T12:30:00Z");
function fixture() {
  const persist = vi.fn(async (_state: unknown) => undefined), ledger = new QuotaLedger({ now: () => at, persist });
  const report = (five: number, week: number) => ledger.recordQuotaReport("codex_cli", { source: "test provider", windows: [{ id: "five_hour", label: "5 часов", usedPercent: five, resetsAt: "2026-11-09T17:00:00Z" }, { id: "week", label: "Неделя", usedPercent: week, resetsAt: "2026-11-12T12:00:00Z" }] });
  return { ledger, persist, report };
}

describe("shared automation policy", () => {
  it("publishes a raised limit only after durable save and cannot lose it to a simultaneous quota report", async () => {
    let release!: () => void, saved: unknown;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const ledger = new QuotaLedger({ persist: async value => { if (++calls === 1) await gate; saved = value; } });
    const update = ledger.setAutomationPolicy({ subscriptions: { codex: { fiveHourPercent: 90 } } });
    await Promise.resolve(); await Promise.resolve();
    expect(ledger.automationPolicy().subscriptions.codex.fiveHourPercent).toBe(70);
    ledger.recordQuotaReport("codex_cli", { source: "concurrent provider", windows: [{ id: "five_hour", label: "5 ч", usedPercent: 30 }] });
    release(); await update;
    await vi.waitFor(() => expect(calls).toBe(2));
    const restored = new QuotaLedger(); restored.restore(saved as never);
    expect(restored.automationPolicy().subscriptions.codex.fiveHourPercent).toBe(90);
    expect(restored.automationPolicy().subscriptions.codex.windows.five_hour.usedPercent).toBe(30);
  });
  it("enforces independent windows for all transports of a subscription and applies edits immediately", async () => {
    const f = fixture(); f.report(69, 55);
    await f.ledger.setAutomationPolicy({ subscriptions: { codex: { fiveHourPercent: 70, weeklyPercent: 50 } } });
    expect(f.ledger.availability("codex_cli", "subscription").usable).toBe(false);
    expect(f.ledger.availability("buzha_codex", "subscription").usable).toBe(false);
    await f.ledger.setAutomationPolicy({ subscriptions: { codex: { weeklyPercent: 80 } } });
    expect(f.ledger.availability("codex_cli", "subscription").usable).toBe(true);
    const policy = f.ledger.automationPolicy();
    expect(policy.subscriptions.codex).toMatchObject({ fiveHourPercent: 70, weeklyPercent: 80, enabled: true });
  });

  it("supports zero and 100 without permitting provider exhaustion", async () => {
    const f = fixture(); f.report(0, 0);
    await f.ledger.setAutomationPolicy({ subscriptions: { codex: { fiveHourPercent: 0 } } });
    expect(f.ledger.availability("codex_cli", "subscription").usable).toBe(false);
    await f.ledger.setAutomationPolicy({ subscriptions: { codex: { fiveHourPercent: 100, weeklyPercent: 100 } } });
    f.report(99, 99); expect(f.ledger.availability("codex_cli", "subscription").usable).toBe(true);
    f.report(100, 99); expect(f.ledger.availability("codex_cli", "subscription").usable).toBe(false);
  });

  it("persists edits and migrates the old single threshold without changing either window", async () => {
    const f = fixture(); f.ledger.restore({ limits: { subscriptionUsageCapPercent: { codex: 61, claude: 49 } } });
    expect(f.ledger.automationPolicy().subscriptions.codex).toMatchObject({ fiveHourPercent: 61, weeklyPercent: 61 });
    await f.ledger.setAutomationPolicy({ subscriptions: { claude: { enabled: false, fiveHourPercent: 50, weeklyPercent: 47 } }, localFallbackEnabled: false });
    const restored = new QuotaLedger(); restored.restore(f.persist.mock.calls.at(-1)![0] as never);
    expect(restored.automationPolicy()).toEqual(f.ledger.automationPolicy());
    expect(restored.availability("local_route", "local").usable).toBe(false);
    expect(restored.availability("buzha_claude", "subscription").usable).toBe(false);
  });

  it("does not turn unknown or stale provider windows into zeros", async () => {
    const f = fixture();
    expect(f.ledger.automationPolicy().subscriptions.codex.windows.five_hour.usedPercent).toBeNull();
    expect(f.ledger.availability("codex_cli", "subscription").usable).toBe(false);
    f.ledger.recordQuotaReport("codex_cli", { source: "partial", windows: [{ id: "five_hour", label: "5 ч", usedPercent: 12 }] });
    expect(f.ledger.automationPolicy().subscriptions.codex.windows.week.usedPercent).toBeNull();
    expect(f.ledger.automationPolicy().subscriptions.codex.windows.five_hour.usedPercent).toBe(12);
  });

  it("rejects invalid limits and reports storage failure without changing active policy", async () => {
    const f = fixture(), before = f.ledger.automationPolicy();
    await expect(f.ledger.setAutomationPolicy({ subscriptions: { codex: { weeklyPercent: 101 } } })).rejects.toThrow();
    await expect(f.ledger.setAutomationPolicy({ subscriptions: { codex: { fiveHourPercent: NaN } } })).rejects.toThrow();
    f.persist.mockRejectedValueOnce(new Error("disk unavailable"));
    await expect(f.ledger.setAutomationPolicy({ localFallbackEnabled: false })).rejects.toThrow("disk unavailable");
    expect(f.ledger.automationPolicy()).toEqual(before);
  });

  it("serializes parallel partial updates so a slider cannot overwrite another", async () => {
    const f = fixture();
    await Promise.all([f.ledger.setAutomationPolicy({ subscriptions: { codex: { fiveHourPercent: 43 } } }), f.ledger.setAutomationPolicy({ subscriptions: { codex: { weeklyPercent: 82 } } })]);
    expect(f.ledger.automationPolicy().subscriptions.codex).toMatchObject({ fiveHourPercent: 43, weeklyPercent: 82 });
  });

  it("exposes the owner switch for cloud executors and applies it to the queue at once", async () => {
    const f = fixture();
    expect(f.ledger.automationPolicy().cloudExecutorsEnabled).toBe(true);
    expect(f.ledger.availability("opencode_cli", "free").usable).toBe(true);
    expect(f.ledger.availability("api_free", "free").usable).toBe(true);
    await f.ledger.setAutomationPolicy({ cloudExecutorsEnabled: false });
    const policy = f.ledger.automationPolicy();
    expect(policy.cloudExecutorsEnabled).toBe(false);
    expect(policy.subscriptions.codex.fiveHourPercent).toBe(70);
    for (const executor of ["opencode_cli", "api_free", "api_paid"]) expect(f.ledger.availability(executor, executor === "api_paid" ? "paid" : "free"))
      .toMatchObject({ usable: false, reason: "Облачные исполнители (OpenCode, API-модели) выключены владельцем." });
    // The subscription is not the owner's cloud switch: its own limits stay in force.
    expect(f.ledger.automationPolicy().cloudExecutorsEnabled).toBe(false);
    const restored = new QuotaLedger(); restored.restore(f.persist.mock.calls.at(-1)![0] as never);
    expect(restored.automationPolicy().cloudExecutorsEnabled).toBe(false);
    await f.ledger.setAutomationPolicy({ cloudExecutorsEnabled: true });
    expect(f.ledger.availability("opencode_cli", "free").usable).toBe(true);
    await expect(f.ledger.setAutomationPolicy({ cloudExecutorsEnabled: "yes" as never })).rejects.toThrow();
  });

  it("checks active model rounds against policy without counting their own queue slot twice", async () => {
    const f = fixture(); f.report(20, 20); const end = f.ledger.begin("codex_cli");
    expect(f.ledger.availability("codex_cli", "subscription").usable).toBe(false);
    expect(f.ledger.automationAllowance("codex_cli", "subscription").usable).toBe(true);
    await f.ledger.setAutomationPolicy({ subscriptions: { codex: { enabled: false } } });
    expect(f.ledger.automationAllowance("codex_cli", "subscription").usable).toBe(false); end();
  });
});
