import { describe, expect, it } from "vitest";
import { DISPATCH_STATE_LABELS, executorBadge, newRequestKey, quotaBand, quotaBars, resolveChoice, type AdvancedExecutorView, type QuotaView } from "./advancedDispatchModel";

const quota = (windows: QuotaView["windows"]): QuotaView => ({ scope: windows.length ? "plan" : "none", state: "reported", windows, exhausted: windows.some(w => w.remainingPercent === 0), resetsAt: null, source: "test", observedAt: null, note: "" });
const win = (id: string, remaining: number | null, stale = false) => ({ id, label: id, usedPercent: remaining === null ? null : 100 - remaining, remainingPercent: remaining, resetsAt: "2026-12-09T15:00:00Z", observedAt: "2026-12-09T12:00:00Z", stale });
const view = (id: string, patch: Partial<AdvancedExecutorView> = {}): AdvancedExecutorView => ({ id, label: id, enabled: true, transport: "t", registered: true, connected: true, available: true,
  connection: { installed: true, authenticated: true }, busy: { activeRuns: 0, limit: 1, tasks: [] }, quota: quota([]),
  models: [{ id: "m1", label: "M1", efforts: ["low", "high"], defaultEffort: "high", available: true }, { id: "m2", label: "M2", efforts: [], available: true }], ...patch });

describe("quota bars", () => {
  it("colours by what is left: >50 green, 20–50 yellow, <20 red", () => {
    expect(quotaBand(win("week", 51))).toBe("green");
    expect(quotaBand(win("week", 50))).toBe("yellow");
    expect(quotaBand(win("week", 20))).toBe("yellow");
    expect(quotaBand(win("week", 19))).toBe("red");
    expect(quotaBand(win("week", 0))).toBe("red");
  });
  it("no data and stale data are grey, never a number", () => {
    expect(quotaBand(undefined)).toBe("unknown");
    expect(quotaBand(win("week", null))).toBe("unknown");
    expect(quotaBand(win("week", 80, true))).toBe("unknown");
    const bars = quotaBars(quota([]));
    expect(bars.map(bar => [bar.id, bar.band, bar.text])).toEqual([["five_hour", "unknown", "5 ч: нет данных"], ["week", "unknown", "нед.: нет данных"]]);
  });
  it("two bars, 5 hours first, width = remaining, tooltip says both left and used and the reset", () => {
    const bars = quotaBars(quota([win("week", 70), win("five_hour", 15)]));
    expect(bars.map(bar => [bar.id, bar.width, bar.band])).toEqual([["five_hour", 15, "red"], ["week", 70, "green"]]);
    expect(bars[0].title).toMatch(/осталось 15% \(израсходовано 85%\), сброс/);
    expect(quotaBars(quota([win("five_hour", 100), win("week", 0)])).map(bar => bar.width)).toEqual([100, 0]);
  });
});

describe("badges keep busy, not connected and exhausted apart", () => {
  it("each blocker has its own word", () => {
    expect(executorBadge(view("a"))).toEqual({ text: "доступен", tone: "ok" });
    expect(executorBadge(view("a", { blocker: { kind: "busy", reason: "" } })).text).toBe("занят");
    expect(executorBadge(view("a", { blocker: { kind: "quota", reason: "" } })).text).toBe("квота исчерпана");
    expect(executorBadge(view("a", { blocker: { kind: "not_connected", reason: "" } })).text).toBe("не подключён");
  });
});

describe("remembered choice", () => {
  it("keeps the saved executor, model and effort while they exist", () => {
    expect(resolveChoice({ executor: "b", model: "m1", effort: "low" }, [view("a"), view("b")])).toEqual({ executor: "b", model: "m1", effort: "low" });
  });
  it("a vanished model falls back to the first live one with its default effort; a disabled executor is skipped", () => {
    expect(resolveChoice({ executor: "b", model: "gone", effort: "low" }, [view("a"), view("b")])).toEqual({ executor: "b", model: "m1", effort: "high" });
    expect(resolveChoice({ executor: "b", model: "m2" }, [view("a"), view("b", { enabled: false })])?.executor).toBe("a");
    expect(resolveChoice({ executor: "a", model: "m2", effort: "high" }, [view("a")])).toEqual({ executor: "a", model: "m2", effort: undefined });
  });
});

it("names a saved queue authorization without calling it a started attempt", () => {
  expect(DISPATCH_STATE_LABELS.scheduled).toBe("в очереди");
  expect(DISPATCH_STATE_LABELS.sending).toBe("отправляется");
  // The saved choice stays exactly what the owner picked while it waits in the queue.
  expect(resolveChoice({ executor: "a", model: "m1", effort: "low" }, [view("a")])).toEqual({ executor: "a", model: "m1", effort: "low" });
});

it("request keys are unique and pass the server's pattern", () => {
  const a = newRequestKey("t-20261209-aba6d1b2"), b = newRequestKey("t-20261209-aba6d1b2");
  expect(a).not.toBe(b);
  expect(a).toMatch(/^[A-Za-z0-9:_.-]{8,120}$/);
});
