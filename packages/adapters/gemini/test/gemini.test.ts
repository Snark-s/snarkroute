import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildNanoBanana2Parts, createGeminiClient, createGeminiLlmNodeRunner, createGeminiProviderAdapter, createNanoBanana2NodeRunner, estimateGeminiPricingQuote, prepareImageInlineData } from "../src/index";

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body)
  } as Response;
}

describe("Gemini adapter", () => {
  it("reads paginated models from the configured Google account", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ models: [{ name: "models/gemini-one" }], nextPageToken: "page 2" }))
      .mockResolvedValueOnce(jsonResponse({ models: [{ name: "models/gemini-two" }] }));
    const models = await createGeminiClient({ token: "fixture", fetchImpl }).listModels();
    expect(models.map(model => model.name)).toEqual(["models/gemini-one", "models/gemini-two"]);
    expect(fetchImpl.mock.calls[1][0]).toContain("pageToken=page%202");
  });
  it("verifies credentials with the lightweight models endpoint", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ models: [{ name: "models/gemini-test" }] }));
    const result = await createGeminiProviderAdapter({ token: "gemini-test-key", fetchImpl }).testConnection?.();
    expect(result).toMatchObject({ status: "verified", ok: true, details: { modelCount: 1 } });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1",
      expect.objectContaining({ headers: expect.objectContaining({ "x-goog-api-key": "gemini-test-key" }) })
    );
  });

  it("normalizes rejected credentials without exposing the provider response", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ error: { message: "secret-key-was-rejected" } }, false, 401));
    const result = await createGeminiProviderAdapter({ token: "gemini-test-key", fetchImpl }).testConnection?.();
    expect(result).toMatchObject({ status: "failed", ok: false, details: { reason: "credentials" } });
    expect(JSON.stringify(result)).not.toContain("secret-key-was-rejected");
  });

  it("normalizes a malformed models response", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ unexpected: true }));
    await expect(createGeminiProviderAdapter({ token: "gemini-test-key", fetchImpl }).testConnection?.()).resolves.toMatchObject({
      status: "failed",
      ok: false,
      details: { reason: "malformed_response" }
    });
  });

  it("fails clearly without a token", async () => {
    const client = createGeminiClient({ token: "" });
    await expect(client.generateContent("gemini-test", [{ text: "hi" }])).rejects.toThrow("GEMINI_API_KEY is not configured.\nOpen Settings \u2192 Secrets \u2192 Gemini and paste your token.");
  });

  it("builds Nano Banana 2 parts with text and image", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sr-gemini-parts-"));
    const imagePath = join(directory, "input.png");
    await writeFile(imagePath, Buffer.from("png"));
    const parts = await buildNanoBanana2Parts({ prompt: "make it shiny", image: imagePath });
    expect(parts[0]).toEqual({ text: "make it shiny" });
    expect(parts[1]).toMatchObject({ inlineData: { mimeType: "image/png" } });
  });

  it("builds Nano Banana 2 parts with multiple images", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sr-gemini-multi-parts-"));
    const first = join(directory, "first.png");
    const second = join(directory, "second.png");
    await writeFile(first, Buffer.from("one"));
    await writeFile(second, Buffer.from("two"));
    const parts = await buildNanoBanana2Parts({ prompt: "combine them", images: [first, second] });
    expect(parts).toHaveLength(3);
    expect(parts[1]).toMatchObject({ inlineData: { mimeType: "image/png" } });
    expect(parts[2]).toMatchObject({ inlineData: { mimeType: "image/png" } });
  });

  it("converts local image input to inline data", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sr-gemini-image-"));
    const imagePath = join(directory, "input.webp");
    await writeFile(imagePath, Buffer.from("webp"));
    await expect(prepareImageInlineData(imagePath)).resolves.toMatchObject({ mimeType: "image/webp", data: Buffer.from("webp").toString("base64") });
  });

  it("Nano Banana 2 runner writes returned inline image locally", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 12 },
        candidates: [
          {
            content: {
              parts: [{ inlineData: { mimeType: "image/png", data: Buffer.from("image").toString("base64") } }]
            }
          }
        ]
      })
    );
    const outputDirectory = await mkdtemp(join(tmpdir(), "sr-gemini-run-"));
    const runner = createNanoBanana2NodeRunner({ token: "token", fetchImpl });
    const result = await runner({
      node: { id: "banana", type: "gemini.nano-banana-2", params: {} },
      params: { prompt: "panel prompt" },
      inputs: { prompt: { text: "connected prompt" } },
      context: { runId: "r", route: {} as never, outputDirectory, nodeOutputs: {}, log: () => undefined }
    });

    expect(result.output).toMatchObject({ model: "gemini-3.1-flash-image-preview", image: { mimeType: "image/png", filename: expect.stringMatching(/banana-/) } });
    expect(result.providerUsage).toMatchObject({ provider: "gemini", model: "gemini-3.1-flash-image-preview", status: "succeeded" });
    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(body.contents[0].parts[0].text).toContain("Return an image result");
    expect(body.contents[0].parts[0].text).toContain("connected prompt");
    expect(result.output).toMatchObject({ cost: { amountUsd: null }, inputImageCount: 0, estimatedCost: null, estimatedCostConfidence: "unknown" });
    expect(JSON.stringify(result.providerUsage)).not.toContain("token");
  });

  it("missing local Gemini price returns unknown quote", () => {
    expect(estimateGeminiPricingQuote({
      provider: "gemini",
      providerModel: "gemini-3.1-flash-image-preview",
      capability: "image.generate",
      params: { localPricingConfig: { models: { "gemini-3.1-flash-image-preview": { currency: "USD", unit: "image", price: null } } } },
      inputMetadata: {}
    })).toMatchObject({ estimatedCost: null, confidence: "unknown", pricingSource: "manual_override" });
  });

  it("local configured Gemini image price produces a quote", () => {
    expect(estimateGeminiPricingQuote({
      provider: "gemini",
      providerModel: "gemini-3.1-flash-image-preview",
      capability: "image.generate",
      params: { n: 2, localPricingConfig: { source: "manual_override", updatedAt: new Date().toISOString(), ttlHours: 24, models: { "gemini-3.1-flash-image-preview": { currency: "USD", unit: "image", price: 0.04 } } } },
      inputMetadata: {}
    })).toMatchObject({ estimatedCost: 0.08, confidence: "estimated", pricingSource: "manual_override", pricingStatus: "fresh" });
  });

  it("stale Gemini manual price returns unknown by default", () => {
    expect(estimateGeminiPricingQuote({
      provider: "gemini",
      providerModel: "gemini-3.1-flash-image-preview",
      capability: "image.generate",
      params: { localPricingConfig: { source: "manual_override", updatedAt: "2020-01-01T00:00:00.000Z", ttlHours: 24, models: { "gemini-3.1-flash-image-preview": { currency: "USD", unit: "image", price: 0.04 } } } },
      inputMetadata: {}
    })).toMatchObject({ estimatedCost: null, confidence: "unknown", pricingSource: "manual_override", pricingStatus: "stale" });
  });

  it("Gemini manual price without updatedAt returns unknown", () => {
    expect(estimateGeminiPricingQuote({
      provider: "gemini",
      providerModel: "gemini-3.1-flash-image-preview",
      capability: "image.generate",
      params: { localPricingConfig: { source: "manual_override", models: { "gemini-3.1-flash-image-preview": { currency: "USD", unit: "image", price: 0.04 } } } },
      inputMetadata: {}
    })).toMatchObject({ estimatedCost: null, confidence: "unknown", pricingStatus: "unknown" });
  });

  it("passes aspect ratio and image size to Gemini image config", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        candidates: [
          {
            content: {
              parts: [{ inlineData: { mimeType: "image/png", data: Buffer.from("image").toString("base64") } }]
            }
          }
        ]
      })
    );
    const outputDirectory = await mkdtemp(join(tmpdir(), "sr-gemini-config-"));
    const runner = createNanoBanana2NodeRunner({ token: "token", fetchImpl });
    await runner({
      node: { id: "banana", type: "gemini.nano-banana-2", params: {} },
      params: { prompt: "make an image", aspectRatio: "16:9", imageSize: "4K" },
      inputs: {},
      context: { runId: "r", route: {} as never, outputDirectory, nodeOutputs: {}, log: () => undefined }
    });

    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(body.generationConfig.imageConfig).toEqual({ aspectRatio: "16:9", imageSize: "4K" });
  });

  it("Gemini LLM runner sends system prompt and returns text", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        candidates: [
          {
            content: {
              parts: [{ text: "A clean funny image prompt." }]
            }
          }
        ]
      })
    );
    const runner = createGeminiLlmNodeRunner({ token: "token", fetchImpl });
    const result = await runner({
      node: { id: "llm", type: "gemini.llm", params: {} },
      params: { systemPrompt: "Rewrite safely.", prompt: "rough joke", model: "gemini-test", max_tokens: 123 },
      inputs: {},
      context: { runId: "r", route: {} as never, outputDirectory: "", nodeOutputs: {}, log: () => undefined }
    });

    expect(result.output).toMatchObject({ text: "A clean funny image prompt.", model: "gemini-test", status: "succeeded", cost: { amountUsd: null } });
    expect(result.providerUsage).toMatchObject({ provider: "gemini", model: "gemini-test", status: "succeeded" });
    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(body.systemInstruction.parts[0].text).toBe("Rewrite safely.");
    expect(body.contents[0].parts[0].text).toBe("rough joke");
    expect(body.generationConfig.responseModalities).toEqual(["TEXT"]);
    expect(body.generationConfig.maxOutputTokens).toBe(123);
    expect(JSON.stringify(result.providerUsage)).not.toContain("token");
  });

  it("Gemini LLM runner sends image inputs to vision-capable text models", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        candidates: [
          {
            content: {
              parts: [{ text: "The image shows a route sketch." }]
            }
          }
        ]
      })
    );
    const runner = createGeminiLlmNodeRunner({ token: "token", fetchImpl });

    await runner({
      node: { id: "llm", type: "gemini.llm", params: {} },
      params: { prompt: "Describe it", model: "gemini-test" },
      inputs: { images: "data:image/png;base64,aaa" },
      context: { runId: "r", route: {} as never, outputDirectory: "", nodeOutputs: {}, log: () => undefined }
    });

    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(body.contents[0].parts).toEqual([
      { text: "Describe it" },
      { inlineData: { mimeType: "image/png", data: "aaa" } }
    ]);
  });

  it("Gemini LLM runner estimates known model cost from usage metadata", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 2000 },
        candidates: [
          {
            content: {
              parts: [{ text: "A cheaper clean prompt." }]
            }
          }
        ]
      })
    );
    const runner = createGeminiLlmNodeRunner({ token: "token", fetchImpl });
    const result = await runner({
      node: { id: "llm", type: "gemini.llm", params: {} },
      params: { prompt: "rough joke", model: "gemini-2.5-flash-lite" },
      inputs: {},
      context: { runId: "r", route: {} as never, outputDirectory: "", nodeOutputs: {}, log: () => undefined }
    });

    expect(result.output).toMatchObject({
      cost: {
        amountUsd: 0.0009,
        inputTokens: 1000,
        outputTokens: 2000,
        inputUsdPerMillionTokens: 0.1,
        outputUsdPerMillionTokens: 0.4
      }
    });
  });

  it("Gemini LLM runner calls Model Gateway", async () => {
    const modelGateway = {
      invoke: vi.fn(async () => ({
        modelId: "gemini-test",
        providerId: "gemini",
        capability: "text.generate",
        output: {
          text: "Gateway text",
          output: { candidates: [{ content: { parts: [{ text: "Gateway text" }] } }] },
          model: "gemini-test"
        },
        raw: {
          model: "gemini-test",
          output: { candidates: [{ content: { parts: [{ text: "Gateway text" }] } }] },
          text: "Gateway text"
        }
      }))
    };
    const runner = createGeminiLlmNodeRunner({ modelGateway });
    const result = await runner({
      node: { id: "llm", type: "gemini.llm", params: {} },
      params: { prompt: "hi", model: "gemini-test" },
      inputs: {},
      context: { runId: "r", route: {} as never, outputDirectory: "", nodeOutputs: {}, log: () => undefined }
    });

    expect(modelGateway.invoke).toHaveBeenCalledWith(expect.objectContaining({
      capability: "text.generate",
      modelRef: "model://gemini/gemini-test",
      input: expect.objectContaining({ prompt: "hi" }),
      metadata: { nodeId: "llm", nodeType: "gemini.llm" }
    }));
    expect(result.output).toMatchObject({ text: "Gateway text", model: "gemini-test", status: "succeeded" });
  });

  it("Nano Banana 2 runner calls Model Gateway", async () => {
    const image = {
      localPath: join(tmpdir(), "gateway-banana.png"),
      path: join(tmpdir(), "gateway-banana.png"),
      filename: "gateway-banana.png",
      mimeType: "image/png",
      sizeBytes: 5,
      sourceNodeId: "banana",
      model: "gemini-3.1-flash-image-preview"
    };
    const modelGateway = {
      invoke: vi.fn(async () => ({
        modelId: "gemini-3.1-flash-image-preview",
        providerId: "gemini",
        capability: "image.generate",
        output: {
          image,
          output: { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "aaa" } }] } }] },
          model: "gemini-3.1-flash-image-preview"
        },
        raw: {
          model: "gemini-3.1-flash-image-preview",
          output: { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "aaa" } }] } }] },
          image: { mimeType: "image/png", dataBase64: "aaa" }
        }
      }))
    };
    const runner = createNanoBanana2NodeRunner({ modelGateway });
    const result = await runner({
      node: { id: "banana", type: "gemini.nano-banana-2", params: {} },
      params: { prompt: "draw" },
      inputs: {},
      context: { runId: "r", route: {} as never, outputDirectory: tmpdir(), nodeOutputs: {}, log: () => undefined }
    });

    expect(modelGateway.invoke).toHaveBeenCalledWith(expect.objectContaining({
      capability: "image.generate",
      modelRef: "model://gemini/gemini-3.1-flash-image-preview",
      input: { prompt: "draw", images: [] },
      metadata: expect.objectContaining({ nodeId: "banana", nodeType: "gemini.nano-banana-2" })
    }));
    expect(result.output).toMatchObject({ image, model: "gemini-3.1-flash-image-preview", status: "succeeded" });
  });

  it("Nano Banana 2 runner reports provider text when no image is returned", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        candidates: [
          {
            content: {
              parts: [{ text: "I can describe the edit, but I did not generate an image." }]
            }
          }
        ]
      })
    );
    const outputDirectory = await mkdtemp(join(tmpdir(), "sr-gemini-no-image-"));
    const runner = createNanoBanana2NodeRunner({ token: "token", fetchImpl });
    await expect(
      runner({
        node: { id: "banana", type: "gemini.nano-banana-2", params: {} },
        params: { prompt: "make an image" },
        inputs: {},
        context: { runId: "r", route: {} as never, outputDirectory, nodeOutputs: {}, log: () => undefined }
      })
    ).rejects.toThrow("Provider text response: I can describe the edit");
  });

  it("serves image.edit and image.reference, which the catalog already advertises", async () => {
    const adapter = createGeminiProviderAdapter({ token: "token", fetchImpl: vi.fn() });
    expect(adapter.capabilities).toEqual(["text.generate", "image.generate", "image.edit", "image.reference"]);
  });

  it("edits a provided image through generateContent and refuses an edit without one", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: Buffer.from("edited").toString("base64") } }] } }] })
    );
    const outputDirectory = await mkdtemp(join(tmpdir(), "sr-gemini-edit-"));
    const adapter = createGeminiProviderAdapter({ token: "token", fetchImpl });
    const result = await adapter.invoke({
      capability: "image.edit",
      model: { id: "gemini-3.1-flash-image", providerId: "gemini", title: "Gemini image", capabilities: ["image.edit"] },
      input: { prompt: "make it blue", images: ["data:image/png;base64," + Buffer.from("src").toString("base64")] },
      parameters: {},
      metadata: { outputDirectory, sourceNodeId: "gemini-panel" }
    } as never);
    expect(result.capability).toBe("image.edit");
    expect((result.output as { image?: { sizeBytes: number } }).image?.sizeBytes).toBeGreaterThan(0);
    await expect(adapter.invoke({
      capability: "image.edit",
      model: { id: "gemini-3.1-flash-image", providerId: "gemini", title: "Gemini image", capabilities: ["image.edit"] },
      input: { prompt: "make it blue" },
      parameters: {},
      metadata: { outputDirectory }
    } as never)).rejects.toThrow("needs at least one input image");
  });
});
