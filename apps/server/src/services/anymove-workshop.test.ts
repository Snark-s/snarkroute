import { describe, expect, it, vi } from "vitest";
import { telaRenderArgs, usableTelaProfile } from "../providers/tela-local";
vi.mock("../providers/tela-local", async importOriginal => ({ ...(await importOriginal<typeof import("../providers/tela-local")>()), telaStatus: async () => ({ available: true, version: "test-local" }) }));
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
    expect(status.video.available).toBe(true);
    expect(status.video.models[0].id).toBe("minimax-h3-fl2va-int4");
    expect(status.video.reason).toContain("Model Gateway");
  });
  it("lists the bundled dragon_roar example for the dragon creature, if present", async () => {
    const status = await anymoveStatus();
    const dragon = status.creatures.find(c => c.id === "dragon");
    expect(dragon).toBeDefined();
    expect(dragon?.examples.some(e => e.id === "dragon_roar")).toBe(true);
  });
});

describe("Tela video integration", () => {
  it("uses the two-view first frame, local preset, and no audio", () => {
    const args = telaRenderArgs({ reference: "ref.png", promptFile: "prompt.txt", preset: "fl2va.txt", output: "motion.mp4", steps: 12, seed: 7 });
    expect(args).toEqual(expect.arrayContaining(["--first-frame", "ref.png", "--prompt", "@prompt.txt", "--frames", "124", "--audio", "none", "-o", "motion.mp4"]));
  });
  it("refuses an unapproved resource profile", () => {
    expect(usableTelaProfile({ decision: { allowed: true }, configured_resources: { configured_job_limit_bytes: 2147483648 } })).toBe(false);
    expect(usableTelaProfile({ decision: { allowed: true }, configured_resources: { configured_job_limit_bytes: 34359738368, ascii_media_staging: "tela_fl2va", owner_allowed_environment: ["TELA_MODELS","TELA_CACHE","COMFYUI_MODELS"] } })).toBe(true);
  });
});
