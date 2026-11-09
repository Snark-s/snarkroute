import { describe, expect, it } from "vitest";
import { QuotaLedger } from "./quota-ledger";

const report = (ledger: QuotaLedger, five: number, week: number, observedAt?: string) => {
  ledger.recordQuotaReport("codex_cli", {
    source: "codex app-server account/rateLimits/read",
    windows: [
      { id: "five_hour", label: "5 часов", usedPercent: five, resetsAt: "2026-11-09T00:00:00Z" },
      { id: "week", label: "Неделя", usedPercent: week, resetsAt: "2026-11-12T00:00:00Z" }
    ]
  });
};

describe("Codex 70% shared subscription budget", () => {
  it("shares the provider's 5h and weekly ceiling with Buzha but not local execution", () => {
    const clock = Date.parse("2026-11-08T20:00:00Z");
    const ledger = new QuotaLedger({ now: () => clock });
    report(ledger, 69, 69);
    expect(ledger.availability("codex_cli", "subscription").usable).toBe(true);
    expect(ledger.availability("buzha_codex", "subscription").usable).toBe(true);
    // The previous 40/day cap, including persisted legacy limits, no longer blocks Codex.
    ledger.limits.dailyRunsPerExecutor.codex_cli = 40;
    ledger.entry("codex_cli").runsToday = 40;
    expect(ledger.availability("codex_cli", "subscription").usable).toBe(true);
    report(ledger, 70, 20);
    expect(ledger.availability("codex_cli", "subscription")).toMatchObject({ usable: false });
    expect(ledger.availability("buzha_codex", "subscription")).toMatchObject({ usable: false });
    expect(ledger.availability("local_route", "local").usable).toBe(true);
    report(ledger, 10, 70);
    expect(ledger.availability("codex_cli", "subscription").usable).toBe(false);
    report(ledger, 12, 35);
    expect(ledger.availability("buzha_codex", "subscription").usable).toBe(true);
  });
  it("preserves manual pause and refuses missing or stale plan data", () => {
    let now = Date.parse("2026-11-08T20:00:00Z");
    const ledger = new QuotaLedger({ now: () => now });
    expect(ledger.availability("codex_cli", "subscription")).toMatchObject({ usable: false });
    report(ledger, 10, 20);
    ledger.limits.ownerPaused = { codex: { since: new Date(now).toISOString() } };
    expect(ledger.availability("codex_cli", "subscription").reason).toContain("выключена владельцем");
    delete ledger.limits.ownerPaused.codex;
    expect(ledger.availability("codex_cli", "subscription").usable).toBe(true);
    now += 31 * 60_000;
    expect(ledger.availability("codex_cli", "subscription")).toMatchObject({ usable: false });
    report(ledger, 1, 30);
    expect(ledger.availability("codex_cli", "subscription").usable).toBe(true);
  });
});
