import { describe, expect, it } from "vitest";
import { QuotaLedger } from "./quota-ledger";

const report = (ledger: QuotaLedger, five: number, week: number) => ledger.recordQuotaReport("claude_code", {
  source: "claude oauth usage",
  windows: [
    { id: "five_hour", label: "5 ч", usedPercent: five, resetsAt: "2026-11-09T03:00:00Z" },
    { id: "week", label: "Неделя", usedPercent: week, resetsAt: "2026-11-10T04:59:59Z" }
  ]
});
describe("Claude subscription 50/50 shared ceiling", () => {
  it("applies separately to both windows and all Claude agents", () => {
    const l = new QuotaLedger({ now: () => Date.parse("2026-11-08T22:00:00Z") });
    report(l,49,49);
    expect(l.availability("claude_code", "subscription").usable).toBe(true);
    expect(l.availability("buzha_claude", "subscription").usable).toBe(true);
    l.limits.dailyRunsPerExecutor.claude_code=40;
    l.entry("claude_code").runsToday=40;
    expect(l.availability("claude_code", "subscription").usable).toBe(true);
    report(l,50,10);
    expect(l.availability("claude_code","subscription").reason).toContain("Claude");
    expect(l.availability("buzha_claude","subscription").usable).toBe(false);
    report(l,10,50);
    expect(l.availability("claude_code","subscription").usable).toBe(false);
    report(l,10,49);
    expect(l.availability("claude_code","subscription").usable).toBe(true);
    l.limits.ownerPaused={claude:{since:new Date().toISOString()}};
    expect(l.availability("claude_code","subscription").reason).toContain("выключена владельцем");
    expect(l.availability("local_route","local").usable).toBe(true);
  });
  it("blocks on stale reports instead of treating unknown as zero", () => {
    let now=Date.parse("2026-11-08T22:00:00Z");
    const l=new QuotaLedger({now:()=>now});
    expect(l.availability("claude_code","subscription").usable).toBe(false);
    report(l,1,1);
    now += 31*60_000;
    expect(l.availability("claude_code","subscription").usable).toBe(false);
  });
});
