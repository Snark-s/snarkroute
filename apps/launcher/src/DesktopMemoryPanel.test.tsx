import { expect, it } from "vitest";
import { memoryReleaseEstimate } from "./DesktopMemoryPanel";

it("keeps an unmeasured estimate unknown while summing measured process groups", () => {
  expect(memoryReleaseEstimate([{ privateRam: 500, vram: 100 }, { privateRam: null, vram: 50 }])).toEqual({ ram: null, vram: 150 });
  expect(memoryReleaseEstimate([{ privateRam: 500, vram: null }])).toEqual({ ram: 500, vram: null });
  expect(memoryReleaseEstimate([])).toEqual({ ram: 0, vram: 0 });
});
