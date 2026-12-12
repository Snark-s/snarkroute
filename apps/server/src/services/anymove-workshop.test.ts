import { describe, expect, it } from "vitest";
import { validateCreatureId, validateAnymoveJob, anymoveStatus } from "./anymove-workshop";

describe("AnyMove workspace contract", () => {
  it("allows only bounded lowercase creature ids", () => {
    expect(validateCreatureId("dragon")).toBe("dragon");
    for (const bad of ["../x", "a/b", "a\\b", "Dragon", "", "1dragon", "x".repeat(33)]) expect(() => validateCreatureId(bad)).toThrow();
  });
  it("allows only solve job ids shaped like their own UUID", () => {
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    expect(validateAnymoveJob("solve-" + uuid)).toBe("solve-" + uuid);
    for (const bad of ["../solve-" + uuid, "solve-1", "rig-" + uuid, "solve-" + uuid + "/.."]) expect(() => validateAnymoveJob(bad)).toThrow();
  });
  it("reports capture/train as admission-gated and video as gateway-only", async () => {
    const status = await anymoveStatus();
    expect(status.capture.available).toBe(status.installed && status.pythonDepsReady);
    expect(status.readerTraining.available).toBe(status.installed && status.pythonDepsReady);
    expect(status.video.available).toBe(false);
    expect(status.video.reason).toContain("Model Gateway");
  });
  it("lists the bundled dragon_roar example for the dragon creature, if present", async () => {
    const status = await anymoveStatus();
    const dragon = status.creatures.find(c => c.id === "dragon");
    expect(dragon).toBeDefined();
    expect(dragon?.examples.some(e => e.id === "dragon_roar")).toBe(true);
  });
});
