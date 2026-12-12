import { describe, expect, it, vi } from "vitest";
import { createStatusProbe } from "./status-probe-cache";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const value = new Promise<T>(finish => { resolve = finish; });
  return { value, resolve };
}

describe("createStatusProbe", () => {
  it("shares concurrent requests and measures freshness from successful completion", async () => {
    let now = 0;
    const first = deferred<number>();
    const load = vi.fn().mockReturnValueOnce(first.value).mockResolvedValue(2);
    const probe = createStatusProbe(load, 100, () => now);

    const request = probe.read();
    expect(probe.read()).toBe(request);
    now = 500;
    first.resolve(1);
    expect(await request).toBe(1);
    now = 599;
    expect(await probe.read()).toBe(1);
    now = 600;
    expect(await probe.read()).toBe(2);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("retries a failed refresh and supports coalescing without caching results", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(1);
    const probe = createStatusProbe(load, 0, () => 0);

    const request = probe.read();
    expect(probe.read()).toBe(request);
    await expect(request).rejects.toThrow("offline");
    expect(await probe.read()).toBe(1);
    expect(await probe.read()).toBe(1);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("lets a read following invalidation replace an unfinished old read", async () => {
    const old = deferred<number>();
    const load = vi.fn().mockReturnValueOnce(old.value).mockResolvedValue(2);
    const probe = createStatusProbe(load, 100, () => 0);

    const request = probe.read();
    probe.invalidate();
    expect(await probe.read()).toBe(2);
    old.resolve(1);
    expect(await request).toBe(1);
    expect(await probe.read()).toBe(2);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
