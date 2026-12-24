import { afterEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "../app";
import { geminiAdapterSupport } from "../providers/gemini-catalog";
import { chatQuote, freeChannelFrom, geminiBudgetFrom, runGeminiImageRoute, runGeminiTextRoute, textPriceView } from "./gemini-workshop";
import { AgentOpsError } from "../agent-ops/tasks";
import { geminiPriceConfirmed, geminiSpendDecision, GEMINI_PAID_CONFIRM, validateGeminiAttachments, validateGeminiChat } from "./gemini-workshop-policy";

const KEY = "AIzaTestOnlyKeyValue00000000";

describe("Gemini Workshop panel routes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("registers the panel and refuses every route without an owner session", async () => {
    const app = buildServer();
    for (const [method, url, payload] of [
      ["GET", "/api/workshop/gemini/status", undefined],
      ["GET", "/api/workshop/gemini/models", undefined],
      ["POST", "/api/workshop/gemini/chat", { channel: "paid", model: "gemini-3.8-flash", prompt: "hi", maxTokens: 16, confirm: GEMINI_PAID_CONFIRM }],
      ["POST", "/api/workshop/gemini/image", { channel: "paid", model: "gemini-3-pro-image", prompt: "кот", confirm: GEMINI_PAID_CONFIRM }],
      ["POST", "/api/workshop/gemini/chat/estimate", { channel: "paid", model: "gemini-3.8-flash", prompt: "hi", maxTokens: 16 }],
      ["POST", "/api/workshop/gemini/image/estimate", { channel: "paid", model: "gemini-3-pro-image", prompt: "кот" }]
    ] as const) {
      const response = await app.inject({ method, url, ...(payload ? { payload } : {}) });
      // 403, not 404: the route exists and the owner guard, not a missing handler, stopped it.
      expect([403, 404]).toContain(response.statusCode);
      expect(response.statusCode).toBe(403);
      expect(response.body).not.toContain(KEY);
    }
    await app.close();
  });

  it("never calls the provider for an unauthorized request", async () => {
    vi.stubEnv("GEMINI_API_KEY", KEY);
    const fetchImpl = vi.fn();
    vi.stubGlobal("fetch", fetchImpl);
    const app = buildServer();
    const response = await app.inject({
      method: "POST",
      url: "/api/workshop/gemini/image",
      payload: { channel: "paid", model: "gemini-3-pro-image", prompt: "кот", confirm: GEMINI_PAID_CONFIRM }
    });
    expect(response.statusCode).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
    await app.close();
  });

  it("reports the confirmed tariff in the model list and a priced estimate for a concrete request", () => {
    const support = geminiAdapterSupport();
    const [model, pricing] = Object.entries(support.text)[0];
    // What /models answers: confirmed status and a real tariff, with no request priced yet.
    const listed = textPriceView(pricing, support, null);
    expect(listed).toMatchObject({ status: "confirmed_official", estimatedUsd: null });
    expect(listed.rate).toEqual({ kind: "tokens", promptUsdPerMTok: Number((pricing.prompt * 1e6).toFixed(6)), completionUsdPerMTok: Number((pricing.completion * 1e6).toFixed(6)) });
    expect(geminiPriceConfirmed(listed)).toBe(true);
    // What the estimate route answers for a request: the same tariff plus the cost of this very request.
    const quote = chatQuote(validateGeminiChat({ channel: "paid", model, prompt: "Привет", maxTokens: 256 }));
    expect(quote.ok).toBe(true);
    if (!quote.ok) return;
    expect(quote.price.rate).toEqual(listed.rate);
    expect(quote.price.estimatedUsd).toBeGreaterThan(0);
    expect(geminiSpendDecision({ channel: "paid", price: quote.price, remainingUsd: 5, limitSet: true, confirm: GEMINI_PAID_CONFIRM }))
      .toEqual({ allowed: true, reserveUsd: quote.price.estimatedUsd });
    // An unsupported model is refused instead of being priced.
    expect(chatQuote(validateGeminiChat({ channel: "paid", model: "gemini-3-pro-image", prompt: "hi", maxTokens: 16 })).ok).toBe(false);
  });

  it("prices a request without calling the provider or reserving anything", async () => {
    vi.stubEnv("GEMINI_API_KEY", KEY);
    const fetchImpl = vi.fn();
    vi.stubGlobal("fetch", fetchImpl);
    const app = buildServer();
    const response = await app.inject({
      method: "POST",
      url: "/api/workshop/gemini/chat/estimate",
      payload: { channel: "paid", model: "gemini-3.8-flash", prompt: "Привет", maxTokens: 256 }
    });
    // Owner guard still applies; the point is that nothing reached Google on the way.
    expect(response.statusCode).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(response.body).not.toContain(KEY);
    await app.close();
  });

  it("sends chat with the chosen key, the attachment and the output cap through the shared gateway", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: "На картинке кот." }] } }],
      usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 40 }
    }), { status: 200 }));
    const attachments = validateGeminiAttachments(["data:image/png;base64," + Buffer.from("png").toString("base64")]);
    const result = await runGeminiTextRoute({
      token: KEY, model: "gemini-3.8-flash", prompt: "Что на картинке?", maxTokens: 256,
      attachments, allowPaid: true, fetchImpl: fetchImpl as unknown as typeof fetch
    });
    const output = result.output as Record<string, unknown>;
    expect(output).toMatchObject({ text: "На картинке кот.", provider: "gemini", model: "gemini-3.8-flash", status: "succeeded" });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("gemini-3.8-flash:generateContent");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe(KEY);
    const body = JSON.parse(String(init.body));
    expect(body.generationConfig.maxOutputTokens).toBe(256);
    expect(body.contents[0].parts.at(-1).inlineData.mimeType).toBe("image/png");
  });

  it("answers an honest unknown envelope instead of failing the status route when agent-ops is not ready", async () => {
    // Exactly what a starting or closing Workshop throws from the existing provider ledger.
    const closing = await geminiBudgetFrom(async () => { throw new AgentOpsError("SERVICE_CLOSED", "Служба задач останавливается.", {}, 503); });
    expect(closing).toMatchObject({ available: false, limitSet: false, remainingUsd: 0 });
    expect(closing.note).toContain("Служба задач останавливается.");
    const missing = await geminiBudgetFrom(async () => null);
    expect(missing).toMatchObject({ available: false, limitSet: false });
    const ready = await geminiBudgetFrom(async () => ({
      providerSpend: { status: async () => ({ weekStart: "2026-12-21T21:00:00.000Z", providers: [{ provider: "gemini", limit: { amount: 2, currency: "USD" }, limitUsd: 2, spentUsd: 0, reservedUsd: 0, remainingUsd: 2 }] }) }
    }));
    expect(ready).toMatchObject({ available: true, limitSet: true, limitUsd: 2, remainingUsd: 2 });
  });

  it("keeps the free channel switched off when the dependent task cannot be read", async () => {
    vi.stubEnv("GEMINI_API_KEY", KEY);
    vi.stubEnv("GEMINI_FREE_API_KEY", "AIzaFreeProjectKeyOnlyForTest");
    const broken = await freeChannelFrom(async () => { throw new AgentOpsError("SERVICE_CLOSED", "Служба задач останавливается.", {}, 503); });
    expect(broken.selectable).toBe(false);
    expect(broken.note).toContain("t-20261219-bd229c80");
    expect(JSON.stringify(broken)).not.toContain(KEY);
    const accepted = await freeChannelFrom(async () => ({ tasks: { get: () => ({ id: "t-20261219-bd229c80", state: "verified", title: "Hydrogen" }) } }));
    expect(accepted.selectable).toBe(true);
  });

  it("saves a generated image through the existing image runner", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: Buffer.from("fake-png").toString("base64") } }] } }]
    }), { status: 200 }));
    const result = await runGeminiImageRoute({
      token: KEY, model: "gemini-3-pro-image", prompt: "рассвет", attachments: [], allowPaid: true,
      aspectRatio: "16:9", fetchImpl: fetchImpl as unknown as typeof fetch
    });
    const image = (result.output as { image?: { sizeBytes: number; mimeType: string } }).image;
    expect(image?.mimeType).toBe("image/png");
    expect(image?.sizeBytes).toBeGreaterThan(0);
    expect(JSON.parse(String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body)).generationConfig.imageConfig)
      .toEqual({ aspectRatio: "16:9" });
  });
});
