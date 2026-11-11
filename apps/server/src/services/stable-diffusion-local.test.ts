import { describe, expect, it } from "vitest";
import { readStableDiffusionStatus, stableDiffusionConfig, stableDiffusionLaunchArgs, stableDiffusionStartupComplete } from "./stable-diffusion-local";

describe("managed AUTOMATIC1111 lifecycle", () => {
  it("does not admit generation while APIs are published but extension defaults are still initializing", () => {
    const previous = "▶ AUTOMATIC1111: old launch\nStartup time: 35.0s\n";
    const initializing = previous + "▶ AUTOMATIC1111: new launch\nRunning on local URL: http://127.0.0.1:7860\n";
    expect(stableDiffusionStartupComplete(initializing)).toBe(false);
    expect(stableDiffusionStartupComplete(initializing + "Startup time: 35.0s (add APIs: 5.5s).\n")).toBe(true);
    expect(stableDiffusionStartupComplete(initializing + "\r  0%| 0/8 [00:00<?, ?it/s]Startup time: 35.0s\n")).toBe(true);
    expect(stableDiffusionStartupComplete("")).toBe(false);
  });
  it("builds the loopback API launch contract without downloads or a public listener", () => {
    const config = stableDiffusionConfig({ STABLE_DIFFUSION_ROOT: "I:/AI/stable-diffusion" });
    expect(stableDiffusionLaunchArgs(config)).toEqual([
      "launch.py", "--skip-prepare-environment", "--api", "--port", "7860",
      "--no-download-sd-model", "--opt-sdp-attention", "--no-half-vae",
      "--data-dir", "I:\\AI\\stable-diffusion", "--models-dir", "I:\\AI\\models"
    ]);
    expect(stableDiffusionLaunchArgs(config)).not.toContain("--listen");
    expect(stableDiffusionConfig({ STABLE_DIFFUSION_MODELS_DIR: "I:/shared-models" }).modelsDir).toBe("I:\\shared-models");
  });

  it("requires both options identity and an sd-models array before reporting ready", async () => {
    const fetchImpl = async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      return new Response(JSON.stringify(path.endsWith("/options") ? { sd_model_checkpoint: "model.safetensors" } : [{ title: "model.safetensors" }]), { status: 200 });
    };
    await expect(readStableDiffusionStatus(fetchImpl as typeof fetch, { STABLE_DIFFUSION_ENABLED: "1", STABLE_DIFFUSION_ROOT: "I:/AI/stable-diffusion" })).resolves.toMatchObject({
      service: "AUTOMATIC1111", state: "ready", online: true, modelCount: 1
    });
    const invalid = async () => new Response("{}", { status: 200 });
    await expect(readStableDiffusionStatus(invalid as typeof fetch, { STABLE_DIFFUSION_ENABLED: "1", STABLE_DIFFUSION_ROOT: "I:/AI/stable-diffusion" })).resolves.toMatchObject({ state: "error", online: false });
    const unrelated = async (input: string | URL | Request) => new Response(JSON.stringify(String(input).endsWith("/options") ? {} : []));
    await expect(readStableDiffusionStatus(unrelated as typeof fetch)).resolves.toMatchObject({ state: "error", online: false });
  });
});
