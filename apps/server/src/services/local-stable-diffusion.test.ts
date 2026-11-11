import { describe, expect, it } from "vitest";
import { normalizeComfyUiModels, normalizeStableDiffusionModels } from "./local-stable-diffusion";

describe("local model discovery", () => {
  it("extracts checkpoint models from a ComfyUI object-info response", () => {
    expect(normalizeComfyUiModels({
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [["sdxl.safetensors", "flux.safetensors"]] } } }
    })).toEqual([
      { title: "sdxl.safetensors", modelName: "sdxl.safetensors" },
      { title: "flux.safetensors", modelName: "flux.safetensors" }
    ]);
  });
});

describe("AUTOMATIC1111 model normalization", () => {
  it("keeps the actual checkpoint title as the provider model id", () => {
    expect(normalizeStableDiffusionModels([
      { title: "realisticVisionV60B1_v51VAE.safetensors [15012c538f]", model_name: "realisticVisionV60B1_v51VAE", filename: "I:/AI/models/realisticVision.safetensors", hash: "15012c538f" },
      { model_name: "fallback-name" },
      { title: "" }
    ])).toEqual([
      { title: "realisticVisionV60B1_v51VAE.safetensors [15012c538f]", modelName: "realisticVisionV60B1_v51VAE", filename: "I:/AI/models/realisticVision.safetensors", hash: "15012c538f" },
      { title: "fallback-name", modelName: "fallback-name", filename: undefined, hash: undefined }
    ]);
  });
});
