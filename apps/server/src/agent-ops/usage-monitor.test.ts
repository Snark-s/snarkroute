import { describe, expect, it } from "vitest";
import { QuotaLedger } from "./quota-ledger";
const start = Date.parse("2026-12-20T12:00:00Z");
const reset = new Date(start + 4 * 3600000).toISOString();
const window = (usedPercent: number, resetsAt = reset) => [{ id: "five_hour", label: "5 часов", usedPercent, resetsAt }];
describe("usage monitor in canonical quota ledger", () => {
  it("calculates rate, exhaustion and owner reserve from provider samples", () => {
    let now = start; const ledger = new QuotaLedger({ now: () => now });
    ledger.recordQuotaReport("codex_cli", { source: "provider", windows: window(40) });
    now += 10 * 60000;
    ledger.recordQuotaReport("codex_cli", { source: "provider", windows: window(50) });
    const report = ledger.automationPolicy().subscriptions.codex.windows.five_hour;
    expect(report.trend.ratePercentPerHour).toBe(60);
    expect(report.trend.estimatedExhaustionAt).toBe(new Date(now + 50 * 60000).toISOString());
    expect(report.trend.estimatedReserveAt).toBe(new Date(now + 20 * 60000).toISOString());
    expect(report.trend.warning).toBeTruthy();
    now += 31 * 60000; expect(ledger.automationPolicy().subscriptions.codex.windows.five_hour.trend.ratePercentPerHour).toBeNull();
  });
  it("does not extrapolate across resets, decreasing usage, missing reports or old samples", () => {
    let now = start; const ledger = new QuotaLedger({ now: () => now });
    expect(ledger.automationPolicy().subscriptions.claude.windows.week.trend.ratePercentPerHour).toBeNull();
    ledger.recordQuotaReport("codex_cli", { source: "provider", windows: window(50) });
    now += 5 * 60000; ledger.recordQuotaReport("codex_cli", { source: "provider", windows: window(10) });
    expect(ledger.automationPolicy().subscriptions.codex.windows.five_hour.trend.ratePercentPerHour).toBeNull();
    now += 5 * 60000; ledger.recordQuotaReport("codex_cli", { source: "provider", windows: window(20, new Date(start + 5 * 3600000).toISOString()) });
    expect(ledger.automationPolicy().subscriptions.codex.windows.five_hour.trend.ratePercentPerHour).toBeNull();
  });
});
