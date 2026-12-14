import { describe, expect, it } from "vitest";
import { gaugeWindows, memoryPercent, validPercent } from "./dashboardReadings";

describe("dashboard readings", () => {
  it("keeps measured zero and full scale distinct from missing or invalid samples", () => {
    expect(memoryPercent({ usedMiB: 0, totalMiB: 100 })).toBe(0);
    expect(memoryPercent({ usedMiB: 8192, totalMiB: 8192 })).toBe(100);
    expect(memoryPercent()).toBeUndefined();
    for (const [usedMiB, totalMiB] of [[0, 0], [-1, 5], [6, 5], [NaN, 5], [10, Infinity]]) {
      expect(memoryPercent({ usedMiB, totalMiB })).toBeUndefined();
    }
    for (const value of [-1, 101, NaN, Infinity, undefined]) expect(validPercent(value)).toBeUndefined();
    expect(validPercent(0)).toBe(0);
    expect(validPercent(100)).toBe(100);
  });

  const now = Date.parse("2026-12-14T12:00:00Z");
  const report = { state: "reported", observedAt: new Date(now).toISOString(), usedPercent: 100 };
  it("shows a real 0% balance and handles reports without individual windows", () => {
    expect(gaugeWindows(report, now)[0].left).toBe(0);
    expect(gaugeWindows({ ...report, usedPercent: 0 }, now)[0].left).toBe(100);
    expect(gaugeWindows({ ...report, simulated: true }, now)).toEqual([]);
    expect(gaugeWindows({ ...report, state: "unknown" }, now)).toEqual([]);
  });
  it("does not refresh an old window with an unrelated report", () => {
    const windows = [
      { id: "five_hour", label: "5ч", usedPercent: 20, observedAt: new Date(now - 1_800_001).toISOString() },
      { id: "week", label: "нед", usedPercent: 25, observedAt: report.observedAt },
    ];
    expect(gaugeWindows({ ...report, windows }, now).map(item => item.left)).toEqual([undefined, 75]);
  });
  it("waits for confirmation after reset and rejects malformed reports", () => {
    for (const patch of [{ resetsAt: report.observedAt }, { resetsAt: "bad" }, { observedAt: "bad" },
      { observedAt: undefined }, { observedAt: new Date(now + 1000).toISOString() }, { usedPercent: -10 }, { usedPercent: 110 }]) {
      expect(gaugeWindows({ ...report, ...patch }, now)[0].left).toBeUndefined();
    }
  });
});
