import { describe, expect, it, vi } from "vitest";
import { createSegmindClient, listSegmindModels, parseSegmindModels, segmindResultUrls } from "../src/index";

describe("Segmind adapter", () => {
  it("parses live model modalities and never equates average credits with a guaranteed quote", () => {
    const models = parseSegmindModels({ models: [
      { slug: "fast-flux-schnell", name: "Fast FLUX", category: "Text To Image", input: ["text"], output: ["image"], average_cost: 0.12 },
      { slug: "wan-video", name: "Wan Video", input: ["text", "image"], output: ["video"] },
      { slug: "../bad", output: ["image"] },
      { slug: "unknown", output: ["nonsense"] }
    ] });
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({ id: "fast-flux-schnell", inputTypes: ["text"], outputTypes: ["image"], averageCostCredits: 0.12 });
    expect(models[1]?.capabilities).toContain("video.generate");
  });
  it("reads the public paginated catalog without an API key", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      models: [{ slug: "mock-image", name: "Mock", input: ["text"], output: ["image"] }],
      total: 1, has_more: false
    }), { status: 200 }));
    const models = await listSegmindModels({ fetchImpl: fetcher as typeof fetch });
    expect(models.map(m => m.id)).toEqual(["mock-image"]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ headers: {} });
  });
  it("submits a paid v2 job once, polls, fetches result, and authenticates with x-api-key", async () => {
    const requests: string[] = [];
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      requests.push(String(url));
      expect((init.headers as Record<string,string>)["x-api-key"]).toBe("SG_1234567890abcdef");
      const path = String(url);
      if (path.endsWith("/v2/mock-model")) return new Response(JSON.stringify({ request_id: "req-12345678" }), { status: 200 });
      if (path.endsWith("/status")) return new Response(JSON.stringify({ status: "COMPLETED" }), { status: 200 });
      return new Response(JSON.stringify({ status: "COMPLETED", output: "https://images.segmind.com/generations/result.png", images: [{ url: "https://images.segmind.com/generations/result.png" }], metrics: { cost: 0.21 } }), { status: 200 });
    });
    const client = createSegmindClient({ apiKey: "SG_1234567890abcdef", fetchImpl: fetcher as unknown as typeof fetch });
    const response = await client.generate("mock-model", { prompt: "A fox" });
    expect(response.result.metrics).toEqual({ cost: 0.21 });
    expect(requests).toHaveLength(3);
    expect(segmindResultUrls(response.result, "image")).toEqual(["https://images.segmind.com/generations/result.png"]);
  });
  it("does not retry submissions after unknown network outcome", async () => {
    const fetcher = vi.fn(async () => { throw new TypeError("connection reset"); });
    const client = createSegmindClient({ apiKey: "SG_1234567890abcdef", fetchImpl: fetcher as unknown as typeof fetch });
    await expect(client.generate("mock-model", { prompt: "hello" })).rejects.toMatchObject({ code: "PROVIDER_OUTCOME_UNKNOWN" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
