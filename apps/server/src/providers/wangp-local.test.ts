import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const lease = vi.fn(async (_runtime: string, _model: string | undefined, run: () => Promise<unknown>) => run());
vi.mock("../agent-ops", () => ({ withLocalRuntimeLease: lease, agentOpsInstance: async () => undefined }));

const catalogState: { models: Array<Record<string, unknown>>; reason?: string } = { models: [] };
const generate = vi.fn();
let outputRoot = "";

vi.mock("../services/wangp-local", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/wangp-local")>();
  return {
    ...actual,
    wangpStatus: async () => ({ available: true, state: "ready" as const, version: "1.30.0" }),
    withWangpSession: async (run: (session: unknown) => Promise<unknown>) => run({ tools: actual.WANGP_REQUIRED_TOOLS }),
    listWangpTextToVideoModels: async () => catalogState.models.map(model => ({ ...model })) as never,
    wangpWeightsReady: async (_session: unknown, modelType: string) => {
      const model = catalogState.models.find(item => item.model_type === modelType);
      if (model?.supported === false) return { ready: false, supported: false, reason: "This model requires exactly one image_refs input." };
      return model?.ready === true ? { ready: true, supported: true, status: "complete" } : { ready: false, supported: true, status: "missing", reason: "веса не скачаны" };
    },
    callWangpTool: async (_session: unknown, name: string, args: Record<string, unknown>) => generate(name, args),
    wangpConfig: () => ({ ...actual.wangpConfig(), root: outputRoot, enabled: true, generationTimeoutMs: 60_000 })
  };
});

const { createWangpVideoRunner, resetWangpCatalogCacheForTests, wangpGenerationSettings, wangpModelsForCatalogV1 } = await import("./wangp-local");

function model(overrides: Record<string, unknown> = {}) {
  return { model_type: "t2v_1.3B", modelType: "t2v_1.3B", name: "Wan2.1 Text2video 1.3B", resolutionBudget: 2088960, framesMinimum: 5, framesMaximum: 97, framesSteps: 4, fps: 16, ready: true, ...overrides };
}

async function runnerContext() {
  const dir = await mkdtemp(join(tmpdir(), "wangp-gateway-"));
  return { node: { id: "generate", type: "ai.video.generate" }, context: { outputDirectory: join(dir, "out"), runId: "gen_1", reportProgress: async () => undefined } };
}

beforeEach(async () => {
  outputRoot = await mkdtemp(join(tmpdir(), "wangp-engine-"));
  await mkdir(join(outputRoot, "outputs"), { recursive: true });
  await writeFile(join(outputRoot, "wgp_config.json"), JSON.stringify({ save_path: "outputs" }), "utf8");
  catalogState.models = [model()];
  generate.mockReset();
  lease.mockClear();
  resetWangpCatalogCacheForTests();
});

afterEach(() => { resetWangpCatalogCacheForTests(); });

describe("WanGP catalog entries", () => {
  it("publishes a ready model as available and a model without weights as unavailable with its reason", async () => {
    catalogState.models = [model(), model({ model_type: "hunyuan_1_5_480_t2v", modelType: "hunyuan_1_5_480_t2v", name: "Hunyuan 480p", ready: false })];
    const entries = await wangpModelsForCatalogV1();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ provider: "wangp_local", providerModelId: "t2v_1.3B", availability: { status: "available", source: "live" } });
    expect(entries[0].outputTypes).toContain("video");
    expect(entries[0].metadata).toMatchObject({ local: true, resourceDemand: "heavy", runtimeId: "wangp" });
    expect(entries[1].availability).toMatchObject({ status: "unavailable", configured: true, reason: "веса не скачаны" });
  });

  it("drops a model WanGP refuses to run from text alone and keeps its reason", async () => {
    catalogState.models = [model(), model({ model_type: "hunyuan_avatar", modelType: "hunyuan_avatar", name: "Hunyuan Avatar", supported: false })];
    const { wangpCatalog } = await import("./wangp-local");
    const catalog = await wangpCatalog();
    expect(catalog.models.map(item => item.modelType)).toEqual(["t2v_1.3B"]);
    expect(catalog.refused).toEqual([{ modelType: "hunyuan_avatar", reason: "This model requires exactly one image_refs input." }]);
    expect((await wangpModelsForCatalogV1()).map(entry => entry.providerModelId)).toEqual(["t2v_1.3B"]);
  });
});

describe("WanGP generation settings", () => {
  it("keeps the request inside the pixel budget and the declared frame grid", () => {
    const settings = wangpGenerationSettings(model() as never, { prompt: "a paper boat", width: 4096, height: 4096, frames: 1000 });
    const [width, height] = settings.resolution.split("x").map(Number);
    expect(width * height).toBeLessThanOrEqual(2088960);
    expect(width % 16).toBe(0);
    expect(settings.video_length).toBe(97);
    expect(wangpGenerationSettings(model() as never, { prompt: "x", frames: 2 }).video_length).toBe(5);
  });
});

describe("WanGP video runner", () => {
  it("refuses a model this installation does not declare", async () => {
    const { node, context } = await runnerContext();
    await expect(createWangpVideoRunner()({ node, params: { prompt: "boat", providerModelId: "nope" }, inputs: {}, context } as never))
      .rejects.toThrow("не объявлена этой установкой");
    expect(generate).not.toHaveBeenCalled();
  });

  it("refuses a declared model whose weights are not on this computer, without starting a generation", async () => {
    catalogState.models = [model({ ready: false })];
    const { node, context } = await runnerContext();
    await expect(createWangpVideoRunner()({ node, params: { prompt: "boat", providerModelId: "t2v_1.3B" }, inputs: {}, context } as never))
      .rejects.toThrow("веса не скачаны");
    expect(lease).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("generates inside the runtime lease, copies the file and reports zero cost with provenance", async () => {
    await writeFile(join(outputRoot, "outputs", "clip.mp4"), Buffer.alloc(4096, 7));
    generate.mockImplementation(async (name: string) => {
      expect(name).toBe("wangp_generate");
      return { status: "done", elapsed_seconds: 42.5, result: { success: true, gallery_items: [{ path: "@outputs/clip.mp4", media_type: "video" }] } };
    });
    const { node, context } = await runnerContext();
    const result = await createWangpVideoRunner()({ node, params: { prompt: "a paper boat on a puddle", providerModelId: "t2v_1.3B", seed: 7 }, inputs: {}, context } as never) as Record<string, any>;

    expect(lease).toHaveBeenCalledWith("wangp", "t2v_1.3B", expect.any(Function));
    expect(generate.mock.calls[0][1]).toMatchObject({ wait: true, settings: { model_type: "t2v_1.3B", prompt: "a paper boat on a puddle", seed: 7 } });
    expect(result.output).toMatchObject({ provider: "wangp_local", model: "t2v_1.3B", estimatedCost: 0, actualCost: 0 });
    expect(await readFile(result.output.video.localPath)).toHaveLength(4096);
    expect(result.provenance).toMatchObject({ provider: "wangp_local", engine: "WanGP MCP (stdio, offline)", jobElapsedSeconds: 42.5 });
    expect(result.providerUsage).toMatchObject({ status: "succeeded", estimatedCost: 0, actualCost: 0, pricingHint: "local-inference-zero-api-cost" });
  });

  it("reports a failed WanGP job as an error instead of a result", async () => {
    generate.mockResolvedValue({ status: "error", result: { success: false, error: "CUDA out of memory" } });
    const { node, context } = await runnerContext();
    await expect(createWangpVideoRunner()({ node, params: { prompt: "boat", providerModelId: "t2v_1.3B" }, inputs: {}, context } as never))
      .rejects.toThrow("CUDA out of memory");
  });

  it("refuses a success without a file in WanGP's own output folders", async () => {
    generate.mockResolvedValue({ status: "done", result: { success: true, gallery_items: [{ path: "C:/elsewhere/clip.mp4", media_type: "video" }] } });
    const { node, context } = await runnerContext();
    await expect(createWangpVideoRunner()({ node, params: { prompt: "boat", providerModelId: "t2v_1.3B" }, inputs: {}, context } as never))
      .rejects.toThrow("файла видео");
  });
});

it("tells the owner WanGP's own reason instead of a bare error", async () => {
  const { wangpFailure } = await import("./wangp-local");
  expect(wangpFailure({ success: false, errors: [{ message: "Wan2.1_VAE_upscale2x.safetensors is missing" }] })).toBe(" · Wan2.1_VAE_upscale2x.safetensors is missing");
  expect(wangpFailure({ error: "нет памяти" })).toBe(" · нет памяти"); expect(wangpFailure({ errors: [] })).toBe(""); expect(wangpFailure(undefined)).toBe("");
});
