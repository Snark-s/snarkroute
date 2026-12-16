import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkshopResource, WorkshopHttpError } from "./workshopResource";

describe("shared Workshop data", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("combines subscribers and skips overlapping refreshes", async () => {
    let finish: (value: string) => void = () => {};
    const load = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const source = new WorkshopResource(load);
    const first = source.subscribe(() => {}, () => 3000);
    const second = source.subscribe(() => {}, () => 5000);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(load).toHaveBeenCalledTimes(1);
    finish("данные");
    await vi.advanceTimersByTimeAsync(2999);
    expect(source.getSnapshot()).toMatchObject({ state: "ready", value: "данные" });
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(2);
    first();
    second();
  });

  it("cancels a request after the last subscriber leaves and restarts on return", async () => {
    const signals: AbortSignal[] = [];
    const load = vi.fn(async (signal: AbortSignal) => {
      signals.push(signal);
      if (signals.length > 1) return [];
      return new Promise<unknown[]>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
    const source = new WorkshopResource(load, items => !items.length);
    const stop = source.subscribe(() => {}, () => 3000);
    await vi.advanceTimersByTimeAsync(1);
    stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(signals[0].aborted).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
    const close = source.subscribe(() => {}, () => 3000);
    await vi.advanceTimersByTimeAsync(1);
    expect(source.getSnapshot().state).toBe("empty");
    close();
  });

  it("keeps the last observation during a disruption and backs off between failures", async () => {
    const load = vi.fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new WorkshopHttpError(503, "недоступно"))
      .mockRejectedValueOnce(new WorkshopHttpError(503, "недоступно"))
      .mockResolvedValueOnce({ count: 2 });
    const source = new WorkshopResource(load);
    const stop = source.subscribe(() => {}, () => 5000);
    await vi.advanceTimersByTimeAsync(1);
    const first = source.getSnapshot().updatedAt;
    await vi.advanceTimersByTimeAsync(5000);
    expect(source.getSnapshot()).toMatchObject({ state: "stale", updatedAt: first, value: { count: 1 } });
    await vi.advanceTimersByTimeAsync(9998);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(3);
    source.invalidate();
    await vi.advanceTimersByTimeAsync(1);
    expect(source.getSnapshot()).toMatchObject({ state: "ready", value: { count: 2 } });
    stop();
  });

  it("discards a cached result when permission is lost", async () => {
    const load = vi.fn().mockResolvedValueOnce(["тест"]).mockRejectedValueOnce(new WorkshopHttpError(403, "доступ закрыт"));
    const source = new WorkshopResource(load);
    const stop = source.subscribe(() => {}, () => 5000);
    await vi.advanceTimersByTimeAsync(5001);
    expect(source.getSnapshot()).toMatchObject({ state: "forbidden" });
    expect(source.getSnapshot().value).toBeUndefined();
    stop();
  });
});
