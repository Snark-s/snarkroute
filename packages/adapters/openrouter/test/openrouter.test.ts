import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import {
  buildChatRequestBody,
  buildImageRequestBody,
  buildOpenRouterVideoRequestBody,
  createOpenRouterImageNodeRunner,
  createModelResolver,
  createOpenRouterClient,
  createOpenRouterProviderAdapter,
  createOpenRouterTextNodeRunner,
  createOpenRouterVideoNodeRunner,
  estimateOpenRouterPricingQuote,
  estimateOpenRouterPricingQuoteFromCatalog,
  openRouterPricingCatalogFromModels,
  parseOpenRouterModelCatalog,
  readOpenRouterPricingCatalogCache,
  refreshOpenRouterPricingCatalog,
  refreshOpenRouterModelCatalog,
  resolveOpenRouterProxyUrl,
  resolveModelProvider
} from "../src/index";

describe("OpenRouter adapter", () => {
  it("passes over a host that refuses a long prompt, asks for the same model again and stops after two such hosts", async () => {
    const refusal = (name: string) => new Response(JSON.stringify({ error: { message: "Provider returned error", code: 400, metadata: { raw: JSON.stringify({ error: { message: "Requested input length 20633 exceeds maximum input length 16383" } }), provider_name: name } } }), { status: 400 });
    const answers = [refusal("DeepInfra"), refusal("Some Host"), new Response(JSON.stringify({ ok: 1 }))], bodies: any[] = [];
    const client = (replies: Response[]) => createOpenRouterClient({ apiKey: "k", fetchImpl: (async (_url: unknown, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return replies.shift()!; }) as never });
    await expect(client(answers).chatCompletions({ model: "m", provider: { sort: "price" } })).resolves.toEqual({ ok: 1 });
    expect(bodies.map(body => body.provider)).toEqual([{ sort: "price" }, { sort: "price", ignore: ["deepinfra"] }, { sort: "price", ignore: ["deepinfra", "some-host"] }]);
    expect(new Set(bodies.map(body => body.model))).toEqual(new Set(["m"]));
    bodies.length = 0;
    await expect(client([refusal("A"), refusal("B"), refusal("C"), refusal("D")]).chatCompletions({ model: "m" })).rejects.toThrow(/16383/);
    expect(bodies).toHaveLength(3);
    bodies.length = 0;
    await expect(client([new Response('{"error":{"message":"bad","metadata":{"provider_name":"A"}}}', { status: 400 })]).chatCompletions({ model: "m" })).rejects.toThrow(/bad/);
    expect(bodies).toHaveLength(1);
  });

  it("builds first/last-frame video requests with supported controls", () => {
    expect(buildOpenRouterVideoRequestBody("kwaivgi/kling-video-o1", "move", {
      duration: "5",
      resolution: "720p",
      aspectRatio: "16:9",
      generate_audio: true,
      negative_prompt: "flicker"
    }, ["data:image/png;base64,first", "data:image/png;base64,last"])).toEqual({
      model: "kwaivgi/kling-video-o1",
      prompt: "move",
      duration: 5,
      resolution: "720p",
      aspect_ratio: "16:9",
      generate_audio: true,
      negative_prompt: "flicker",
      frame_images: [
        { frame_type: "first_frame", type: "image_url", image_url: { url: "data:image/png;base64,first" } },
        { frame_type: "last_frame", type: "image_url", image_url: { url: "data:image/png;base64,last" } }
      ]
    });
  });

  it("builds a chat completions request with supported parameters only", () => {
    expect(buildChatRequestBody("openai/gpt-5.2", [{ role: "user", content: "hi" }], { temperature: 0.2, max_tokens: 42, presence_penalty: 1 })).toEqual({
      model: "openai/gpt-5.2",
      messages: [{ role: "user", content: "hi" }],
      temperature: 0.2,
      max_tokens: 42
    });
  });

  it("passes OpenAI image aspect ratio through OpenRouter image_config", () => {
    const body = buildImageRequestBody("openai/gpt-5.4-image-2", "draw", { aspectRatio: "16:9", imageSize: "low" });
    expect(body).toMatchObject({
      model: "openai/gpt-5.4-image-2",
      messages: [{ role: "user", content: "draw" }],
      modalities: ["image", "text"],
      image_config: { aspect_ratio: "16:9" },
      quality: "low"
    });
    expect(body).not.toHaveProperty("aspect_ratio");
  });

  it("builds a Gemini-compatible image request with image_config", () => {
    expect(buildImageRequestBody("google/gemini-3.1-flash-image-preview", "draw", { aspectRatio: "16:9", imageSize: "2K" })).toMatchObject({
      model: "google/gemini-3.1-flash-image-preview",
      messages: [{ role: "user", content: "draw" }],
      modalities: ["image", "text"],
      image_config: {
        aspect_ratio: "16:9",
        image_size: "2K"
      }
    });
  });

  it("attaches input images to image requests", () => {
    expect(buildImageRequestBody("openai/gpt-5.4-image-2", "edit", {}, ["data:image/png;base64,aaa"])).toMatchObject({
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "edit" },
          { type: "image_url", image_url: { url: "data:image/png;base64,aaa" } }
        ]
      }]
    });
  });

  it("returns a clear error when the API key is missing", async () => {
    const previous = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    await expect(createOpenRouterClient({ fetchImpl: vi.fn() as unknown as typeof fetch }).testConnection()).rejects.toThrow("OpenRouter API key is missing.");
    if (previous === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previous;
  });

  it("tests connection with a mocked successful response", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: { label: "test" } }), { status: 200 })) as unknown as typeof fetch;
    await expect(createOpenRouterClient({ apiKey: "sk-test", fetchImpl }).testConnection()).resolves.toEqual({ ok: true });
  });

  it("retries transient catalog network failures once", async () => {
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { label: "test" } }), { status: 200 })) as unknown as typeof fetch;

    await expect(createOpenRouterClient({ apiKey: "sk-test", fetchImpl, retryDelayMs: 0 }).testConnection()).resolves.toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("retries a paid POST only when the connection was never established", async () => {
    const connectTimeout = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" })
    });
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(connectTimeout)
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "vid_1" }), { status: 200 })) as unknown as typeof fetch;

    await expect(createOpenRouterClient({ apiKey: "sk-test", fetchImpl, retryDelayMs: 0 }).createVideo({ model: "m" })).resolves.toEqual({ id: "vid_1" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not retry a paid POST after an error that may follow a sent request", async () => {
    const reset = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" })
    });
    const fetchImpl = vi.fn().mockRejectedValue(reset) as unknown as typeof fetch;

    await expect(createOpenRouterClient({ apiKey: "sk-test", fetchImpl, retryDelayMs: 0 }).createVideo({ model: "m" })).rejects.toThrow("OpenRouter is unreachable");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("uses OPENROUTER_BASE_URL when no explicit base URL is provided", async () => {
    const previous = process.env.OPENROUTER_BASE_URL;
    process.env.OPENROUTER_BASE_URL = "https://openrouter.local/api/v1/";
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: { label: "test" } }), { status: 200 })) as unknown as typeof fetch;

    try {
      await createOpenRouterClient({ apiKey: "sk-test", fetchImpl }).testConnection();
      expect(fetchImpl).toHaveBeenCalledWith("https://openrouter.local/api/v1/key", expect.any(Object));
    } finally {
      if (previous === undefined) delete process.env.OPENROUTER_BASE_URL;
      else process.env.OPENROUTER_BASE_URL = previous;
    }
  });

  it("resolves an explicit OpenRouter proxy before standard proxy environment variables", () => {
    expect(resolveOpenRouterProxyUrl({
      explicitProxyUrl: "http://127.0.0.1:10809",
      env: {
        OPENROUTER_PROXY_URL: "http://openrouter-proxy.local:8080",
        HTTPS_PROXY: "http://https-proxy.local:8080",
        HTTP_PROXY: "http://http-proxy.local:8080"
      }
    })).toBe("http://127.0.0.1:10809");
    expect(resolveOpenRouterProxyUrl({
      env: {
        OPENROUTER_PROXY_URL: "http://openrouter-proxy.local:8080",
        HTTPS_PROXY: "http://https-proxy.local:8080"
      }
    })).toBe("http://openrouter-proxy.local:8080");
  });

  it("handles invalid API keys with a human error", async () => {
    const fetchImpl = vi.fn(async () => new Response("bad key", { status: 401 })) as unknown as typeof fetch;
    await expect(createOpenRouterClient({ apiKey: "sk-bad", fetchImpl }).testConnection()).rejects.toThrow("OpenRouter API key seems invalid.");
  });

  it("emits the shared structured insufficient-funds error on 402", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: { message: "Insufficient credits" } }), { status: 402 })) as unknown as typeof fetch;
    await expect(createOpenRouterClient({ apiKey: "sk-test", fetchImpl }).testConnection()).rejects.toMatchObject({
      errorCode: "provider_insufficient_funds",
      providerId: "openrouter"
    });
  });

  it("refreshes and saves the model catalog cache", async () => {
    const dir = await mkdtemp(join(tmpdir(), "snarkroute-openrouter-"));
    try {
      const cachePath = join(dir, "openrouter-models.json");
      const fetchImpl = vi.fn(async (url: string | URL | Request) => {
        const href = String(url);
        if (href.endsWith("/videos/models")) {
          return new Response(JSON.stringify({ data: [{ id: "kwaivgi/kling-video-o1", name: "Kling Video O1", pricing: { generation: "0.08" } }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: [{ id: "openai/gpt-5.2", name: "GPT" }] }), { status: 200 });
      }) as unknown as typeof fetch;
      const cache = await refreshOpenRouterModelCatalog({ fetchImpl, cachePath });
      expect(cache.models).toHaveLength(2);
      expect(cache.sourceCounts).toEqual({ models: 1, videoModels: 1 });
      expect(await readFile(cachePath, "utf8")).toContain("openai/gpt-5.2");
      expect(await readFile(cachePath, "utf8")).toContain("kwaivgi/kling-video-o1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses OpenRouter video model catalog metadata", () => {
    expect(parseOpenRouterModelCatalog({
      data: [{
        id: "kwaivgi/kling-v3.0-pro",
        name: "Kling v3.0 Pro",
        architecture: { input_modalities: ["text", "image"], output_modalities: ["video"] },
        supported_durations: ["5", "10"],
        supported_aspect_ratios: ["16:9", "9:16"],
        supported_resolutions: ["720p", "1080p"],
        supported_frame_images: ["first_frame", "last_frame"],
        generate_audio: true,
        seed: false,
        allowed_passthrough_parameters: ["negative_prompt"],
        pricing: { generation: "0.1" }
      }]
    }, "video")).toEqual([expect.objectContaining({
      provider: "openrouter",
      kind: "video",
      id: "kwaivgi/kling-v3.0-pro",
      name: "Kling v3.0 Pro",
      architecture: { input_modalities: ["text", "image"], output_modalities: ["video"], modality: undefined },
      supported_durations: ["5", "10"],
      supported_aspect_ratios: ["16:9", "9:16"],
      supported_resolutions: ["720p", "1080p"],
      supported_frame_image_modes: ["first_frame", "last_frame"],
      generate_audio: true,
      seed: false,
      allowed_passthrough_parameters: ["negative_prompt"],
      pricing: { generation: "0.1" }
    })]);
  });

  it("refreshes and saves the pricing catalog cache from /models pricing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "snarkroute-openrouter-pricing-"));
    try {
      const cachePath = join(dir, "model-pricing", "openrouter.json");
      const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "openai/gpt-5.2", pricing: { prompt: "0.000001", completion: "0.000002" } }] }), { status: 200 })) as unknown as typeof fetch;
      const cache = await refreshOpenRouterPricingCatalog({ fetchImpl, cachePath });
      expect(cache.models["openai/gpt-5.2"].pricing).toMatchObject({ prompt: "0.000001" });
      expect(await readOpenRouterPricingCatalogCache(cachePath)).toMatchObject({ provider: "openrouter", source: "openrouter_models_catalog" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses catalogs defensively when optional fields are missing", () => {
    expect(parseOpenRouterModelCatalog({ data: [{ id: "x/y" }, { name: "missing id" }] })).toEqual([
      { id: "x/y", provider: "openrouter", kind: "text", architecture: { input_modalities: undefined, output_modalities: undefined, modality: undefined }, supported_durations: undefined, supported_aspect_ratios: undefined, supported_resolutions: undefined, supported_frame_image_modes: undefined, generate_audio: undefined, seed: undefined, allowed_passthrough_parameters: undefined, context_length: undefined, description: undefined, name: undefined, pricing: undefined, supported_parameters: undefined, top_provider: undefined }
    ]);
  });

  it("returns unknown cost instead of a fake number when pricing is absent", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "hello" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 })) as unknown as typeof fetch;
    const runner = createOpenRouterTextNodeRunner({ apiKey: "sk-test", fetchImpl });
    const result = await runner({
      node: { id: "n1", type: "ai.text" },
      params: { model: "openai/gpt-5.2", prompt: "hi" },
      inputs: {},
      context: { runId: "r1", route: { routeVersion: "0.1", route: { id: "r", title: "R", author: {} }, nodes: [], edges: [] }, outputDirectory: "", nodeOutputs: {}, log: () => undefined }
    });
    expect((result.output as Record<string, unknown>).estimatedCost).toBeNull();
    expect((result.output as Record<string, unknown>).pricingSource).toBe("unknown");
  });

  it("catalog pricing.image produces an image-generation quote", () => {
    expect(estimateOpenRouterPricingQuote({
      logicalModel: "image.nano-banana",
      provider: "openrouter",
      providerModel: "google/gemini-image",
      capability: "image.generate",
      params: { n: 2, pricing: { image: "0.03" } },
      inputMetadata: {}
    })).toMatchObject({ estimatedCost: 0.06, currency: "USD", confidence: "exact", pricingSource: "openrouter_catalog" });
  });

  it("missing catalog pricing returns an unknown quote", () => {
    expect(estimateOpenRouterPricingQuote({
      provider: "openrouter",
      providerModel: "openai/gpt-5.2",
      capability: "text.generate",
      params: {},
      inputMetadata: {}
    })).toMatchObject({ estimatedCost: null, confidence: "unknown" });
  });

  it("cached pricing catalog is usable by quote", () => {
    const catalog = openRouterPricingCatalogFromModels([{ id: "openai/gpt-5.2", pricing: { request: 0.01 } }]);
    expect(estimateOpenRouterPricingQuoteFromCatalog({
      provider: "openrouter",
      providerModel: "openai/gpt-5.2",
      capability: "text.generate",
      params: {},
      inputMetadata: {}
    }, catalog)).toMatchObject({ estimatedCost: 0.01, pricingStatus: "fresh", pricingSource: "openrouter_models_catalog" });
  });

  it("text runner calls Model Gateway", async () => {
    const modelGateway = {
      invoke: vi.fn(async () => ({
        modelId: "openai/gpt-5.2",
        providerId: "openrouter",
        capability: "text.generate",
        output: {
          text: "hello",
          output: { choices: [{ message: { content: "hello" } }], usage: { prompt_tokens: 1 } },
          model: "openai/gpt-5.2",
          estimatedCost: null
        },
        raw: { choices: [{ message: { content: "hello" } }], usage: { prompt_tokens: 1 } }
      }))
    };
    const runner = createOpenRouterTextNodeRunner({ modelGateway });
    const result = await runner({
      node: { id: "n1", type: "ai.text" },
      params: { model: "openai/gpt-5.2", prompt: "hi" },
      inputs: {},
      context: { runId: "r1", route: { routeVersion: "0.1", route: { id: "r", title: "R", author: {} }, nodes: [], edges: [] }, outputDirectory: "", nodeOutputs: {}, log: () => undefined }
    });

    expect(modelGateway.invoke).toHaveBeenCalledWith(expect.objectContaining({
      capability: "text.generate",
      modelRef: "model://openrouter/openai/gpt-5.2",
      input: expect.objectContaining({ prompt: "hi" }),
      metadata: { nodeId: "n1", nodeType: "ai.text", warnings: [] }
    }));
    expect(result.output).toMatchObject({ text: "hello", provider: "openrouter", model: "openai/gpt-5.2" });
  });

  it("runs image-capable OpenRouter slugs without a hardcoded local mapping", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "sr-openrouter-image-"));
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { images: [{ image_url: { url: "data:image/png;base64,aaa" } }] } }] }), { status: 200 })) as unknown as typeof fetch;
    const runner = createOpenRouterImageNodeRunner({
      apiKey: "sk-test",
      fetchImpl,
      modelResolver: createModelResolver([])
    });
    const result = await runner({
      node: { id: "n1", type: "ai.image.generate" },
      params: { model: "openai/gpt-5.4-image-2", providerMode: "openrouter", prompt: "draw" },
      inputs: {},
      context: { runId: "r1", route: { routeVersion: "0.1", route: { id: "r", title: "R", author: {} }, nodes: [], edges: [] }, outputDirectory, nodeOutputs: {}, log: () => undefined }
    });
    expect((result.output as Record<string, unknown>).requestModelSlug).toBe("openai/gpt-5.4-image-2");
    expect((result.output as Record<string, unknown>).selectedModelLabel).not.toBe("OpenAI: GPT-5.4 Image 2");
    const image = (result.output as { image: { localPath: string } }).image;
    expect(await readFile(image.localPath)).toEqual(Buffer.from("aaa", "base64"));
  });

  it("image runner calls Model Gateway", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "sr-openrouter-gateway-image-"));
    const image = { localPath: join(outputDirectory, "image.png"), path: join(outputDirectory, "image.png"), filename: "image.png", mimeType: "image/png", sourceNodeId: "n1", model: "openai/gpt-5.4-image-2" };
    const modelGateway = {
      invoke: vi.fn(async () => ({
        modelId: "openai/gpt-5.4-image-2",
        providerId: "openrouter",
        capability: "image.generate",
        output: {
          image,
          output: { choices: [{ message: { images: [{ image_url: { url: "data:image/png;base64,aaa" } }] } }] },
          model: "openai/gpt-5.4-image-2",
          estimatedCost: null
        },
        raw: { choices: [{ message: { images: [{ image_url: { url: "data:image/png;base64,aaa" } }] } }] }
      }))
    };
    const runner = createOpenRouterImageNodeRunner({ modelGateway });
    const result = await runner({
      node: { id: "n1", type: "ai.image.generate" },
      params: { model: "openai/gpt-5.4-image-2", providerMode: "openrouter", prompt: "draw" },
      inputs: {},
      context: { runId: "r1", route: { routeVersion: "0.1", route: { id: "r", title: "R", author: {} }, nodes: [], edges: [] }, outputDirectory, nodeOutputs: {}, log: () => undefined }
    });

    expect(modelGateway.invoke).toHaveBeenCalledWith(expect.objectContaining({
      capability: "image.generate",
      modelRef: "model://openrouter/openai/gpt-5.4-image-2",
      input: { prompt: "draw", images: [] },
      metadata: expect.objectContaining({ nodeId: "n1", nodeType: "ai.image.generate" })
    }));
    expect(result.output).toMatchObject({ image, requestModelSlug: "openai/gpt-5.4-image-2", status: "succeeded" });
  });

  it("runs OpenRouter video generation through submit, poll, and local download", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "sr-openrouter-video-"));
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/videos") && init?.method === "POST") return new Response(JSON.stringify({ id: "video-job-1" }), { status: 200 });
      if (url.endsWith("/videos/video-job-1")) return new Response(JSON.stringify({ status: "completed", unsigned_urls: ["https://openrouter.ai/api/v1/videos/video-job-1/content?index=0"] }), { status: 200 });
      if (url.includes("/videos/video-job-1/content")) {
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer sk-test");
        return new Response(Buffer.from("video-bytes"), { status: 200, headers: { "content-type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    try {
      const runner = createOpenRouterVideoNodeRunner({ apiKey: "sk-test", fetchImpl, videoPollIntervalMs: 0 });
      const result = await runner({
        node: { id: "n1", type: "ai.video.generate" },
        params: { model: "kwaivgi/kling-v3.0-pro", prompt: "move slowly", duration: "5", resolution: "720p" },
        inputs: {},
        context: { runId: "r1", route: { routeVersion: "0.1", route: { id: "r", title: "R", author: {} }, nodes: [], edges: [] }, outputDirectory, nodeOutputs: {}, log: () => undefined }
      });
      const video = (result.output as { video: { localPath: string } }).video;
      expect(await readFile(video.localPath)).toEqual(Buffer.from("video-bytes"));
      expect(result.output).toMatchObject({ provider: "openrouter", model: "kwaivgi/kling-v3.0-pro", status: "succeeded" });
      expect(fetchImpl).toHaveBeenCalledWith("https://openrouter.ai/api/v1/videos", expect.objectContaining({ method: "POST" }));
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  });

  it("OpenRouter provider adapter works through the Gateway contract", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "hello" } }] }), { status: 200 })) as unknown as typeof fetch;
    const adapter = createOpenRouterProviderAdapter({ apiKey: "sk-test", fetchImpl });
    await expect(adapter.invoke({
      capability: "text.generate",
      modelRef: "model://openrouter/openai/gpt-5.2",
      model: { id: "openai/gpt-5.2", providerId: "openrouter", title: "GPT", capabilities: ["text.generate"] },
      input: { prompt: "hi" }
    }, { providerId: "openrouter", enabled: true, credentialRef: "provider.openrouter.default" })).resolves.toMatchObject({
      providerId: "openrouter",
      modelId: "openai/gpt-5.2",
      output: { text: "hello" }
    });
  });
});

describe("resolveModelProvider", () => {
  const mappings = [
    { id: "text.default", task: "text", openrouterModel: "openai/gpt-5.2", status: "supported" as const },
    { id: "image.nano-banana", task: "image", label: "Nano Banana", openrouterModel: null, directProvider: "gemini", directModel: "gemini-3.1-flash-image-preview", status: "unknown" as const }
  ];

  it("auto uses OpenRouter when mapping is supported", () => {
    expect(createModelResolver(mappings)({ task: "text", modelId: "text.default", providerMode: "auto" }).provider).toBe("openrouter");
  });

  it("auto uses direct only when an explicit direct mapping exists", () => {
    expect(resolveModelProvider({ task: "image", modelId: "image.nano-banana", providerMode: "auto", mappings })).toMatchObject({ provider: "direct", directProvider: "gemini", fallbackUsed: false });
  });

  it("providerMode=openrouter fails clearly when no OpenRouter model exists", () => {
    expect(() => resolveModelProvider({ task: "image", modelId: "image.nano-banana", providerMode: "openrouter", mappings })).toThrow("This model is listed in the UI but has no executable image route.");
  });

  it("direct route requires an explicit direct mapping", () => {
    expect(() => resolveModelProvider({ task: "image", modelId: "openai/gpt-5.4-image-2", providerMode: "direct", mappings })).toThrow("Direct API route requires a provider mapping for openai/gpt-5.4-image-2, but none was found.");
  });

  it("auto does not silently switch unknown OpenRouter slugs to Direct", () => {
    expect(() => resolveModelProvider({ task: "image", modelId: "openai/gpt-5.4-image-2", providerMode: "auto", mappings })).toThrow("Auto route cannot resolve this model because image support is unknown. Choose OpenRouter or Direct API explicitly.");
  });

  it("auto resolves a catalog-verified OpenRouter image slug to OpenRouter", () => {
    expect(resolveModelProvider({
      task: "image",
      modelId: "openai/gpt-5-image-mini",
      providerMode: "auto",
      mappings: [{
        id: "openai/gpt-5-image-mini",
        task: "image",
        label: "OpenAI: GPT-5 Image Mini",
        openrouterModel: "openai/gpt-5-image-mini",
        supportsImageGeneration: "supported",
        routeSupport: { openrouter: "supported", direct: "unknown" },
        status: "supported"
      }]
    })).toMatchObject({
      provider: "openrouter",
      model: "openai/gpt-5-image-mini",
      selectedConnectionRoute: "auto",
      supportsImageGeneration: "supported"
    });
  });

  it("does not expose the old mapped-yet error", () => {
    expect(() => resolveModelProvider({ task: "image", modelId: "missing-model", providerMode: "openrouter", mappings })).toThrow("This model is not available for image generation.");
    try {
      resolveModelProvider({ task: "image", modelId: "missing-model", providerMode: "openrouter", mappings });
    } catch (error) {
      expect(String(error)).not.toContain(["mapped", "yet"].join(" "));
    }
  });
});
