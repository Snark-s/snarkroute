import { describe, expect, it, vi } from "vitest";
import { createStatusProbe } from "./status-probe-cache";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const value = new Promise<T>(finish => { resolve = finish; });
  return { value, resolve };
}

describe("createStatusProbe", () => {
  it("lets go of a probe that never answers: its readers get an error, the next one asks anew", async () => {
    let calls = 0;
    const probe = createStatusProbe(() => ++calls === 1 ? new Promise<number>(() => undefined) : Promise.resolve(7), 100, () => 0, 0, 30);
    const both = await Promise.allSettled([probe.read(), probe.read()]);
    expect(both.map(item => item.status)).toEqual(["rejected", "rejected"]);
    expect(calls).toBe(1);
    expect(await probe.read()).toBe(7);
  });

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

  it("answers with the known value at once while one refresh runs behind it, and says when it was read", async () => {
    let now = 0;
    const next = deferred<number>();
    const load = vi.fn().mockResolvedValueOnce(1).mockReturnValueOnce(next.value).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(9);
    const probe = createStatusProbe(load, 100, () => now, 1000);
    expect(probe.updatedAt()).toBeUndefined();
    expect(await probe.read()).toBe(1);
    now = 500;
    expect(await Promise.all([probe.read(), probe.read()])).toEqual([1, 1]);
    expect(load).toHaveBeenCalledTimes(2); expect(probe.updatedAt()).toBe(0);
    next.resolve(2); await new Promise(done => setTimeout(done));
    expect(await probe.read()).toBe(2); expect(probe.updatedAt()).toBe(500);
    now = 700; expect(await probe.read()).toBe(2); await new Promise(done => setTimeout(done));
    expect(await probe.read()).toBe(2); // the failed refresh changed nothing
    now = 5000; probe.invalidate(); expect(await probe.read()).toBe(9);
    now = 7000; expect(await probe.read()).toBe(9); expect(probe.updatedAt()).toBe(7000); // too old to be shown: waited for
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
