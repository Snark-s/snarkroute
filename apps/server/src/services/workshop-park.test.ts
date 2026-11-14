import { describe, expect, it, vi } from "vitest";
import { parkStatus, parkWorkshop, unparkWorkshop, type ParkDeps, type ParkState, type ParkTask } from "./workshop-park";

function harness(options: { tasks?: ParkTask[]; runtimes?: Array<{ id: string; canStop: boolean }>; saved?: ParkState; failStart?: string[]; failStop?: string[] } = {}) {
  let saved = options.saved;
  const tasks = options.tasks ?? [];
  const calls: string[] = [];
  const deps: ParkDeps = {
    snapshot: async () => ({ runtimes: (options.runtimes ?? []).map(runtime => ({ id: runtime.id, control: { canStop: runtime.canStop } })) }),
    stopRuntime: vi.fn(async (id: string) => { calls.push(`stop:${id}`); if (options.failStop?.includes(id)) throw new Error("Ownership not verified"); }),
    startRuntime: vi.fn(async (id: string) => { calls.push(`start:${id}`); if (options.failStart?.includes(id)) throw new Error("GPU busy"); }),
    tasks: {
      list: () => tasks,
      pause: vi.fn(async (id: string) => { calls.push(`pause:${id}`); const task = tasks.find(item => item.id === id)!; task.state = "paused"; }),
      resume: vi.fn(async (id: string) => { calls.push(`resume:${id}`); const task = tasks.find(item => item.id === id)!; task.state = "queued"; })
    },
    load: () => saved,
    save: (state) => { saved = state; },
    now: () => "2026-11-14T13:00:00.000Z"
  };
  return { deps, calls, saved: () => saved };
}

describe("park the workshop", () => {
  it("pauses live tasks before stopping owned services, remembers both and skips the rest", async () => {
    const h = harness({
      tasks: [{ id: "t1", state: "running" }, { id: "t2", state: "queued" }, { id: "t3", state: "verified" }, { id: "t4", state: "cancelled" }, { id: "t5", state: "paused" }],
      runtimes: [{ id: "factory", canStop: true }, { id: "ollama", canStop: false }, { id: "flux3", canStop: false }, { id: "buzha", canStop: true }]
    });
    const result = await parkWorkshop(h.deps);
    expect(h.calls).toEqual(["pause:t1", "pause:t2", "stop:factory", "stop:buzha"]);
    expect(h.saved()).toEqual({ parkedAt: "2026-11-14T13:00:00.000Z", runtimes: ["factory", "buzha"], tasks: ["t1", "t2"] });
    expect(result.tasks.every(item => item.ok)).toBe(true);
  });

  it("does not remember a service whose stop was refused, and reports it", async () => {
    const h = harness({ runtimes: [{ id: "factory", canStop: true }, { id: "buzha", canStop: true }], failStop: ["factory"] });
    const result = await parkWorkshop(h.deps);
    expect(h.saved()?.runtimes).toEqual(["buzha"]);
    expect(result.results).toEqual([{ id: "factory", ok: false, error: "Ownership not verified" }, { id: "buzha", ok: true }]);
  });

  it("writes nothing when there was nothing to park", async () => {
    const h = harness({ runtimes: [{ id: "ollama", canStop: false }] });
    await parkWorkshop(h.deps);
    expect(h.saved()).toBeUndefined();
    expect(parkStatus(h.deps).parked).toBe(false);
  });

  it("parking twice keeps the first set and the original time", async () => {
    const h = harness({ saved: { parkedAt: "2026-11-14T10:00:00.000Z", runtimes: ["factory"], tasks: ["t1"] }, runtimes: [{ id: "tove", canStop: true }], tasks: [{ id: "t1", state: "paused" }, { id: "t9", state: "queued" }] });
    await parkWorkshop(h.deps);
    expect(h.saved()).toEqual({ parkedAt: "2026-11-14T10:00:00.000Z", runtimes: ["factory", "tove"], tasks: ["t1", "t9"] });
  });
});

describe("bring the workshop back", () => {
  it("starts exactly the saved services, resumes only parked paused tasks and clears the memory", async () => {
    const h = harness({
      saved: { parkedAt: "x", runtimes: ["factory", "buzha"], tasks: ["t1", "t2", "t3"] },
      tasks: [{ id: "t1", state: "paused" }, { id: "t2", state: "verified" }, { id: "t3", state: "queued" }, { id: "other", state: "paused" }]
    });
    const result = await unparkWorkshop(h.deps);
    expect(h.calls).toEqual(["start:factory", "start:buzha", "resume:t1"]);
    expect(h.saved()).toBeUndefined();
    expect(result.parked).toBe(false);
  });

  it("keeps what could not be restored for a retry, never forcing a start", async () => {
    const h = harness({
      saved: { parkedAt: "x", runtimes: ["factory", "buzha"], tasks: ["t1"] },
      tasks: [{ id: "t1", state: "running", pauseRequestedAt: "now" }],
      failStart: ["factory"]
    });
    const result = await unparkWorkshop(h.deps);
    expect(h.saved()).toEqual({ parkedAt: "x", runtimes: ["factory"], tasks: ["t1"] });
    expect(result.parked).toBe(true);
    expect(h.deps.startRuntime).toHaveBeenCalledWith("factory");
    expect(h.deps.tasks.resume).not.toHaveBeenCalled();
  });

  it("is a harmless no-op when nothing is parked", async () => {
    const h = harness();
    const result = await unparkWorkshop(h.deps);
    expect(result).toEqual({ ok: true, parked: false, results: [], tasks: [] });
    expect(h.calls).toEqual([]);
  });
});
