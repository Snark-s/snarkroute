import { describe, expect, it, vi } from "vitest";
import { snarkBridgeWatchJob } from "./snarkbridge-watch";
import type { SnarkBridgeStatus } from "./snarkbridge-local";

const st = (status: SnarkBridgeStatus["status"], extra: Partial<SnarkBridgeStatus> = {}) => ({ status, summary: status, ownerStopped: false, ...extra }) as SnarkBridgeStatus;
function setup(...sequence: SnarkBridgeStatus[]) {
  let n = 0;
  const status = vi.fn(async () => sequence[Math.min(n++, sequence.length - 1)]);
  const restart = vi.fn(async (_reason: string) => undefined), notify = vi.fn();
  return { job: snarkBridgeWatchJob({ status, restart, notify, wait: async () => undefined, now: () => 1e12 }), restart, notify };
}

// Owner, 02.12.2026: «Проверять бридж каждые полчаса. Если не отвечает — перезапустить».
describe("SnarkBridge watch on the Workshop clock", () => {
  it("runs every 30 minutes and leaves an answering bridge alone", async () => {
    const { job, restart } = setup(st("running"));
    expect(job.cadence).toEqual({ everyMs: 30 * 60_000 });
    await job.run();
    expect(restart).not.toHaveBeenCalled();
  });

  it("one missed probe is not a failure", async () => {
    const { job, restart } = setup(st("error"), st("running"));
    await job.run();
    expect(restart).not.toHaveBeenCalled();
  });

  it.each(["error", "degraded", "stopped"] as const)("restarts after three %s probes and waits for recovery", async bad => {
    const { job, restart, notify } = setup(st(bad), st(bad), st(bad), st("starting"), st("running"));
    await expect(job.run()).resolves.toMatchObject({ restarted: true });
    expect(restart).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
  });

  it("respects the owner's stop and a start in progress", async () => {
    for (const seen of [st("stopped", { ownerStopped: true }), st("starting")]) {
      const { job, restart } = setup(seen);
      await job.run();
      expect(restart).not.toHaveBeenCalled();
    }
  });

  it("a restart that did not help fails the job and tells the owner once a day", async () => {
    const { job, notify } = setup(st("error"));
    await expect(job.run()).rejects.toThrow(/не ответил/);
    await expect(job.run()).rejects.toThrow(/не ответил/);
    expect(notify).toHaveBeenCalledOnce();
  });
});
