import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTripoGenerationNodeRunner } from "../src/index";

const model = "v3.5-20261108";
function run(params: Record<string, unknown>, outputDirectory: string, fetchImpl: typeof fetch, apiKey = "mock") {
  const runner = createTripoGenerationNodeRunner({ apiKey, fetchImpl, pollIntervalMs: 1 });
  return runner({
    node: { id: "generate", type: "ai.3d.generate" }, inputs: {},
    params: { providerModelId: model, ...params }, context: { outputDirectory }
  } as Parameters<typeof runner>[0]);
}

describe("Tripo H3.5 generation", () => {
  it.each(["text", "image"])("generates GLB from %s and records provider credits", async mode => {
    const dir = await mkdtemp(join(tmpdir(), "tripo-generation-"));
    const image = join(dir, "test.png");
    const cdn = "https://cdn.tripo3d.ai/asset.glb";
    const seen: string[] = [];
    const mock: typeof fetch = async (url, init) => {
      if (String(url) === cdn) {
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        return new Response("glTF");
      }
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer mock");
      const path = new URL(String(url)).pathname;
      seen.push(path);
      if (path === "/v3/files") {
        expect((init?.body as FormData).get("file")).toMatchObject({ type: "image/png" });
        return Response.json({ code: 0, data: { file_token: "file_test" } });
      }
      if (path === "/v3/tasks/t1") return Response.json({ code: 0, data: {
        status: "success", output: { model_url: cdn }, credits_consumed: 7
      } });
      expect(path).toBe("/v3/generation/" + mode + "-to-model");
      expect(JSON.parse(String(init?.body))).toEqual(mode === "text"
        ? { model, prompt: "pot", texture: true, pbr: true, texture_quality: "detailed", face_limit: 40000 }
        : { model, input: "file_test", texture: false, pbr: false });
      return Response.json({ code: 0, data: { task_id: "t1" } });
    };
    try {
      await writeFile(image, "png");
      const result = await run(mode === "text"
        ? { prompt: " pot ", texture_quality: "detailed", face_count: 40000 }
        : { images: [{ localPath: image }], texture: false, enable_pbr: true }, dir, mock);
      expect(seen).toHaveLength(mode === "text" ? 2 : 3);
      expect(result).toMatchObject({
        output: { model: { filename: "tripo-t1.glb" }, taskId: "t1" },
        providerUsage: { provider: "tripo", model, metrics: { tripoCreditsConsumed: 7 } }
      });
      expect(await readFile(join(dir, "assets", "tripo-t1.glb"), "utf8")).toBe("glTF");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects missing credentials and invalid inputs before any network call", async () => {
    const mock = vi.fn();
    await expect(run({ prompt: "pot" }, "", mock, "")).rejects.toThrow("TRIPO_API_KEY");
    await expect(run({}, "", mock)).rejects.toThrow(/prompt/i);
    await expect(run({ prompt: "x".repeat(1025) }, "", mock)).rejects.toThrow(/1024/);
    await expect(run({ images: ["a.png", "b.png"] }, "", mock)).rejects.toThrow(/one image/i);
    await expect(run({ images: ["file.obj"] }, "", mock)).rejects.toThrow(/PNG/);
    expect(mock).not.toHaveBeenCalled();
  });
});
