import { expect, it } from "vitest";
import { loadOf, type ActivitySample } from "./activity";

const sample = (extra: Partial<ActivitySample> = {}): ActivitySample => ({ at: "2026-12-22T12:00:00Z", ok: true, renders: [],
  tree: [{ pid: 10, parent: 1, ramMiB: 100 }, { pid: 11, parent: 10, ramMiB: 300 }, { pid: 12, parent: 11, ramMiB: 50 }, { pid: 20, parent: 1, ramMiB: 4000 }, { pid: 0, parent: 0, ramMiB: 0 }],
  processes: [{ pid: 12, name: "node", gpuPercent: 30, vramMiB: 512, cpuPercent: 12.5 }, { pid: 20, name: "blender", gpuPercent: 90, vramMiB: 8000, cpuPercent: 50 }], ...extra });

it("adds up a started program with its children and leaves the neighbours out", () => {
  expect(loadOf(sample(), 10)).toEqual({ ramMiB: 450, vramMiB: 512, gpuPercent: 30, cpuPercent: 12.5 });
  expect(loadOf(sample(), 12)).toEqual({ ramMiB: 50, vramMiB: 512, gpuPercent: 30, cpuPercent: 12.5 });
});
it("measures nothing when the program has ended or the counters failed", () => {
  expect(loadOf(sample(), 99)).toBeUndefined();
  expect(loadOf(sample({ ok: false }), 10)).toBeUndefined();
  expect(loadOf(sample({ tree: undefined }), 10)).toBeUndefined();
});
it("survives a circle of reused process numbers", () => {
  expect(loadOf(sample({ tree: [{ pid: 5, parent: 6, ramMiB: 1 }, { pid: 6, parent: 5, ramMiB: 2 }], processes: [] }), 5)).toEqual({ ramMiB: 3, vramMiB: 0, gpuPercent: 0, cpuPercent: 0 });
});
