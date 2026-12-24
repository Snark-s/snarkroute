import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureLocalUpscaleOnline, localUpscaleModels, type LocalUpscaleRuntimeStatus } from "./local-upscale-local";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const status = (state: LocalUpscaleRuntimeStatus["state"], error?: string): LocalUpscaleRuntimeStatus =>
  ({ service: "Local Upscale", state, online: state === "ready", configured: true, activeJobs: 0, endpoint: "", ...(error ? { error } : {}) });

describe("image upscale without a running worker", () => {
  it("lists every registered model and says which weights are on disk", () => {
    const root = mkdtempSync(join(tmpdir(), "upscale-")); roots.push(root);
    mkdirSync(join(root, "models")); mkdirSync(join(root, ".venv", "Scripts"), { recursive: true });
    writeFileSync(join(root, "model-registry.json"), JSON.stringify({ models: [
      { id: "4x-a", display_name: "A", scale_factor: 4, recommended_tile_size: 128, resource: { filename: "a.pth" } },
      { id: "4x-b", display_name: "B", scale_factor: 4, recommended_tile_size: 512, resource: { filename: "b.pth" } }] }));
    writeFileSync(join(root, "models", "a.pth"), "x");
    expect(localUpscaleModels(root, {}).map(model => model.weights_installed)).toEqual([false, false]);
    writeFileSync(join(root, ".venv", "Scripts", "python.exe"), "x");
    expect(localUpscaleModels(root, {}).map(model => [model.id, model.weights_installed])).toEqual([["4x-a", true], ["4x-b", false]]);
  });

  it("reads the real registry", () => {
    expect(localUpscaleModels().map(model => model.id)).toEqual(expect.arrayContaining(["4x-realesrgan-x4plus", "4x-ultrasharp-v2-dat2-onnx", "4x-lexica-hat"]));
  });

  it("wakes a sleeping worker once, leaves a running one alone and reports a failed start", async () => {
    const start = vi.fn(async () => undefined);
    const states = [status("stopped"), status("starting"), status("starting"), status("ready")];
    await ensureLocalUpscaleOnline({ read: async () => states.shift()!, start, stepMs: 1 });
    expect(start).toHaveBeenCalledTimes(1);
    await ensureLocalUpscaleOnline({ read: async () => status("busy"), start, stepMs: 1 });
    expect(start).toHaveBeenCalledTimes(1);
    const broken = [status("stopped"), status("error", "exited before it became ready")];
    await expect(ensureLocalUpscaleOnline({ read: async () => broken.shift()!, start, stepMs: 1 })).rejects.toThrow("exited before");
    await expect(ensureLocalUpscaleOnline({ read: async () => status("starting"), start, stepMs: 1, timeoutMs: 5 })).rejects.toThrow("did not start in time");
  });
});
