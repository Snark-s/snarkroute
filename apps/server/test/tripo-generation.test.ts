import { afterEach, expect, it, vi } from "vitest";
import { assembleModelCatalogV1, fallbackProviderModelsForCatalogV1, modelOptionsForNodeV1 } from "../src/services/model-catalog-v1";
import { providerNodeManifests } from "../src/providers/provider-node-manifests";

afterEach(() => { vi.unstubAllEnvs(); });

it("offers Tripo generation only with credentials and keeps existing processing separate", () => {
  vi.stubEnv("REPLICATE_API_TOKEN", "");
  vi.stubEnv("TRIPO_API_TOKEN", "");
  vi.stubEnv("TRIPO_API_KEY", "");
  const catalog = () => assembleModelCatalogV1({ fallbackModels: fallbackProviderModelsForCatalogV1() });
  const options = () => modelOptionsForNodeV1("ai.3d.generate", catalog());
  expect(options().some(m => m.provider === "tripo")).toBe(false);
  vi.stubEnv("TRIPO_API_KEY", "test");
  expect(providerNodeManifests().find(m => m.id === "ai.3d.generate")?.enabled).toBe(true);
  expect(options().filter(m => m.provider === "tripo")).toMatchObject([{ providerModelId: "v3.5-20261108" }]);
  expect(modelOptionsForNodeV1("ai.model.rig", catalog()).some(m => m.providerModelId === "rig-v2.5")).toBe(true);
  vi.stubEnv("REPLICATE_API_TOKEN", "test");
  expect(options().some(m => m.provider === "replicate")).toBe(true);
});

it("checks the balance without posting a generation task", async () => {
  vi.stubEnv("TRIPO_API_KEY", "mock-tripo");
  const mock = vi.fn(async () => Response.json({ code: 0, data: { balance: 0 } }));
  vi.stubGlobal("fetch", mock);
  try {
    const { testProviderConnection } = await import("../src/providers/connection-tests");
    const result = await testProviderConnection("tripo");
    expect(result).toMatchObject({ ok: true, status: "verified" });
    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock).toHaveBeenCalledWith("https://openapi.tripo3d.ai/v3/account/balance", expect.any(Object));
    expect(JSON.stringify(result)).not.toContain("mock-tripo");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("routes a Model Gateway request to Tripo and returns a GLB", async () => {
  vi.stubEnv("TRIPO_API_KEY", "mock-tripo");
  vi.stubEnv("REPLICATE_API_TOKEN", "");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "tripo-job-"));
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push(String(url));
    if (String(url).endsWith("/generation/text-to-model")) return Response.json({ code: 0, data: { task_id: "job1" } });
    if (String(url).endsWith("/tasks/job1")) return Response.json({ code: 0, data: {
      status: "success", output: { model_url: "https://cdn.tripo3d.ai/test.glb" }, credits_consumed: 7
    } });
    if (String(url) === "https://cdn.tripo3d.ai/test.glb") return new Response("glTF");
    throw new Error("Unexpected request: " + url);
  });
  try {
    const { ModelGatewayJobService } = await import("../src/model-gateway-jobs/service");
    const service = new ModelGatewayJobService(dir);
    const job = await service.create({ nodeType: "ai.3d.generate", capability: "model.generate", provider: "tripo",
      providerModelId: "v3.5-20261108", modelId: "tripo/v3.5-20261108", prompt: "teapot", routingPolicy: { allowPaid: true } });
    await vi.waitFor(async () => {
      const result = await service.get(job.id);
      expect(result?.status, JSON.stringify(result?.error)).toBe("completed");
      expect(result?.result).toMatchObject({ provider: "tripo", mimeType: "model/gltf-binary", filename: "tripo-job1.glb" });
    }, { timeout: 3000 });
    expect(calls).toEqual(["https://openapi.tripo3d.ai/v3/generation/text-to-model",
      "https://openapi.tripo3d.ai/v3/tasks/job1", "https://cdn.tripo3d.ai/test.glb"]);
  } finally {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
