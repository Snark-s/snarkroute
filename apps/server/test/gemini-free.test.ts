import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/app";
import {
  createGeminiFreeTextNodeRunner, geminiFreeApiKey, geminiFreeGenerateText, geminiFreePricingQuote, GeminiFreeUnavailableError,
  GEMINI_FREE_KEY_ENV, GEMINI_FREE_MODEL, GEMINI_FREE_PROVIDER
} from "../src/providers/gemini-free";
import { geminiFreeModelsForCatalogV1, resetGeminiFreeCatalogCache } from "../src/providers/gemini-free-catalog";
import { modelCostTier } from "../src/services/model-routing-policy";
import { ApiAgentExecutor } from "../src/agent-ops/api-executor";
import { geminiFreeExecutor, geminiFreeTransport } from "../src/agent-ops/gemini-free-executor";
import { QuotaLedger } from "../src/agent-ops/quota-ledger";
import { AdvancedExecutors } from "../src/agent-ops/advanced-executors";
import type { ApiReviewerModel } from "../src/agent-ops/api-reviewer";

const FREE_KEY = "free-project-key-0001", PAID_KEY = "paid-gemini-key-0002";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function modelsPage(name = `models/${GEMINI_FREE_MODEL}`) {
  return { models: [{ name, displayName: "Gemini 4 Hydrogen", inputTokenLimit: 1_000_000, outputTokenLimit: 65_536, supportedGenerationMethods: ["generateContent"] }] };
}

function textAnswer(text: string) {
  return { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7 } };
}

function runnerInput(params: Record<string, unknown>) {
  return {
    node: { id: "answer", type: "ai.text", params },
    params,
    inputs: {} as Record<string, unknown>,
    context: { outputDirectory: ".", log: () => {}, signal: new AbortController().signal }
  } as unknown as Parameters<ReturnType<typeof createGeminiFreeTextNodeRunner>>[0];
}

describe("free Gemini channel (gemini_free)", () => {
  beforeEach(() => { resetGeminiFreeCatalogCache(); });
  afterEach(() => { vi.unstubAllEnvs(); resetGeminiFreeCatalogCache(); });

  describe("fail-closed without its own key", () => {
    it("never reads the paid GEMINI_API_KEY", () => {
      vi.stubEnv("GEMINI_API_KEY", PAID_KEY);
      vi.stubEnv(GEMINI_FREE_KEY_ENV, "");
      expect(geminiFreeApiKey()).toBeUndefined();
    });

    it("offers no catalog model and makes no request", async () => {
      vi.stubEnv("GEMINI_API_KEY", PAID_KEY);
      vi.stubEnv(GEMINI_FREE_KEY_ENV, "");
      const fetchImpl = vi.fn();
      vi.stubGlobal("fetch", fetchImpl);
      try {
        expect(await geminiFreeModelsForCatalogV1()).toEqual([]);
        expect(fetchImpl).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("fails the node instead of falling back to the paid provider", async () => {
      vi.stubEnv("GEMINI_API_KEY", PAID_KEY);
      vi.stubEnv(GEMINI_FREE_KEY_ENV, "");
      const fetchImpl = vi.fn();
      await expect(createGeminiFreeTextNodeRunner({ fetchImpl: fetchImpl as unknown as typeof fetch })(runnerInput({ prompt: "привет" })))
        .rejects.toBeInstanceOf(GeminiFreeUnavailableError);
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  describe("paid channel regression", () => {
    it("keeps the paid Gemini key and model list untouched by the free source", async () => {
      vi.stubEnv("GEMINI_API_KEY", PAID_KEY);
      vi.stubEnv(GEMINI_FREE_KEY_ENV, FREE_KEY);
      const seen: string[] = [];
      const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
        seen.push(String((init?.headers as Record<string, string> | undefined)?.["x-goog-api-key"]));
        return jsonResponse(modelsPage());
      });
      vi.stubGlobal("fetch", fetchImpl as unknown as typeof fetch);
      try {
        const models = await geminiFreeModelsForCatalogV1();
        expect(models).toHaveLength(1);
        expect(models[0].provider).toBe(GEMINI_FREE_PROVIDER);
        expect(seen).toEqual([FREE_KEY]);
        expect(seen).not.toContain(PAID_KEY);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("prices the free route at zero with its provenance, and the paid one stays priced per token", () => {
      const quote = geminiFreePricingQuote(GEMINI_FREE_MODEL);
      expect(quote).toMatchObject({ provider: GEMINI_FREE_PROVIDER, estimatedCost: 0, currency: "USD", breakdown: { prompt: 0, completion: 0 } });
      expect(quote.pricingSource).toContain("snarkradar-518211");
      expect(quote.warnings?.[0]).toContain("биллинг");
    });
  });

  describe("catalog identity and cost tier", () => {
    it("publishes a live free text route the shared catalog reads as free", async () => {
      vi.stubEnv(GEMINI_FREE_KEY_ENV, FREE_KEY);
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(modelsPage())) as unknown as typeof fetch);
      try {
        const [model] = await geminiFreeModelsForCatalogV1();
        expect(model).toMatchObject({ provider: GEMINI_FREE_PROVIDER, providerModelId: GEMINI_FREE_MODEL });
        expect(model.availability).toMatchObject({ status: "available", source: "live", configured: true });
        expect(model.metadata?.credentialEnv).toBe(GEMINI_FREE_KEY_ENV);
        expect(model.metadata?.toolCalling).toBe("unverified");
        expect(modelCostTier(model.provider, model.providerModelId, model.metadata ?? {}, model.pricing, model.outputTypes)).toBe("free");
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("offers nothing when the project cannot see the model", async () => {
      vi.stubEnv(GEMINI_FREE_KEY_ENV, FREE_KEY);
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(modelsPage("models/gemini-3.8-flash"))) as unknown as typeof fetch);
      try {
        expect(await geminiFreeModelsForCatalogV1()).toEqual([]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("reports nothing when the key is rejected, instead of a verified source", async () => {
      vi.stubEnv(GEMINI_FREE_KEY_ENV, FREE_KEY);
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: { code: 403, message: "PERMISSION_DENIED" } }, 403)) as unknown as typeof fetch);
      try {
        expect(await geminiFreeModelsForCatalogV1()).toEqual([]);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("quota and transient failures", () => {
    it("fails closed on a spent free quota (429) without retrying or escalating", async () => {
      vi.stubEnv("GEMINI_API_KEY", PAID_KEY);
      vi.stubEnv(GEMINI_FREE_KEY_ENV, FREE_KEY);
      const fetchImpl = vi.fn(async () => jsonResponse({ error: { code: 429, status: "RESOURCE_EXHAUSTED" } }, 429));
      const error = await geminiFreeGenerateText({ prompt: "hi", fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} }).catch(caught => caught);
      expect(error).toBeInstanceOf(GeminiFreeUnavailableError);
      expect(String((error as Error).message)).toContain("429");
      expect(String((error as Error).message)).not.toContain(PAID_KEY);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("retries a transient 503 a bounded number of times and then answers", async () => {
      vi.stubEnv(GEMINI_FREE_KEY_ENV, FREE_KEY);
      let call = 0;
      const fetchImpl = vi.fn(async () => {
        call += 1;
        return call === 1 ? jsonResponse({ error: { code: 503 } }, 503) : jsonResponse(textAnswer("готово"));
      });
      const result = await geminiFreeGenerateText({ prompt: "hi", fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} });
      expect(result.text).toBe("готово");
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it("gives up after the retry budget and never switches provider", async () => {
      vi.stubEnv(GEMINI_FREE_KEY_ENV, FREE_KEY);
      const fetchImpl = vi.fn(async () => jsonResponse({ error: { code: 503 } }, 503));
      await expect(geminiFreeGenerateText({ prompt: "hi", fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} }))
        .rejects.toBeInstanceOf(GeminiFreeUnavailableError);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    });
  });

  describe("routing through the node runner", () => {
    it("calls the free endpoint with the free key and reports its own provenance", async () => {
      vi.stubEnv("GEMINI_API_KEY", PAID_KEY);
      vi.stubEnv(GEMINI_FREE_KEY_ENV, FREE_KEY);
      const urls: string[] = [], keys: string[] = [];
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        urls.push(String(url));
        keys.push(String((init?.headers as Record<string, string> | undefined)?.["x-goog-api-key"]));
        return jsonResponse(textAnswer("ответ"));
      });
      const result = await createGeminiFreeTextNodeRunner({ fetchImpl: fetchImpl as unknown as typeof fetch })(
        runnerInput({ prompt: "вопрос", providerModelId: GEMINI_FREE_MODEL, executionProvider: GEMINI_FREE_PROVIDER })
      );
      expect(urls[0]).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_FREE_MODEL}:generateContent`);
      expect(keys).toEqual([FREE_KEY]);
      expect(result.output?.text).toBe("ответ");
      expect(result.provenance).toMatchObject({ provider: GEMINI_FREE_PROVIDER, model: GEMINI_FREE_MODEL });
      expect(result.output?.estimatedCost).toBe(0);
      expect(result.providerUsage?.provider).toBe(GEMINI_FREE_PROVIDER);
    });
  });

  describe("owner-only secret", () => {
    it("reports only whether the free key is configured, never its value", async () => {
      vi.stubEnv(GEMINI_FREE_KEY_ENV, FREE_KEY);
      const app = buildServer();
      try {
        const response = await app.inject({ method: "GET", url: "/api/settings" });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ geminiFree: { configured: true, model: GEMINI_FREE_MODEL } });
        expect(response.body).not.toContain(FREE_KEY);
      } finally {
        await app.close();
      }
    });

    it("refuses an empty key and keeps the paid key in place", async () => {
      vi.stubEnv("GEMINI_API_KEY", PAID_KEY);
      vi.stubEnv(GEMINI_FREE_KEY_ENV, "");
      const app = buildServer();
      try {
        const response = await app.inject({ method: "POST", url: "/api/settings/gemini-free-token", payload: { geminiFreeApiKey: "   " } });
        expect(response.statusCode).toBe(400);
        expect(process.env.GEMINI_API_KEY).toBe(PAID_KEY);
        expect(process.env[GEMINI_FREE_KEY_ENV]).toBe("");
      } finally {
        await app.close();
      }
    });
  });

  describe("shared executor dispatcher", () => {
    const model: ApiReviewerModel = { provider: GEMINI_FREE_PROVIDER, providerModelId: GEMINI_FREE_MODEL, displayName: "Gemini 4 Hydrogen", family: "gemini", tier: "free", contextTokens: 1_000_000 };

    it("appears in api_free as a registered free model, with no claim of a verified run", async () => {
      const executor = new ApiAgentExecutor("free", { models: async () => [model], runText: async () => ({ ok: true, text: "{}" }), spend: { reserve: async () => ({ granted: false }), settle: async () => {} } as never });
      const probe = await executor.probe(true);
      expect(probe.installed).toBe(true);
      expect(probe.model).toBe(GEMINI_FREE_MODEL);
      expect(probe.detail).toContain("Gemini 4 Hydrogen");
      expect(executor.profile.costTier).toBe("free");
    });

    it("is on the owner's list with Helium and Hydrogen, explains a missing key and never swaps the chosen model", async () => {
      vi.stubEnv(GEMINI_FREE_KEY_ENV, "");
      const calls: string[] = [];
      const executor = geminiFreeExecutor({ runText: async target => { calls.push(target.providerModelId); return { ok: false, error: "лимит (429)" }; }, spend: {} as never });
      expect(executor.profile).toMatchObject({ explicitOnly: true, costTier: "free" });
      expect(await executor.probe(true)).toMatchObject({ installed: false, detail: expect.stringContaining("API-ключи") });
      expect((await geminiFreeTransport().models()).map(item => [item.id, item.available])).toEqual([["gemini-helium", false], ["gemini-4-hydrogen", false]]);
      let state: unknown = { executors: [{ id: "codex_cli", enabled: true, addedAt: "" }], freehandAdded: true };
      const list = () => new AdvancedExecutors({ store: { readState: async () => state, writeState: async (_key: string, value: unknown) => { state = value; } } as never, adapters: [executor], transports: [], ledger: {} as never, probes: () => new Map(), refreshProbes: async () => {}, runningTasks: () => [] });
      expect((await list().list()).map(item => item.id)).toEqual(["codex_cli", "gemini_free"]);
      await list().change("remove", "gemini_free");
      expect((await list().list()).map(item => item.id)).toEqual(["codex_cli"]);
      vi.stubEnv(GEMINI_FREE_KEY_ENV, FREE_KEY); resetGeminiFreeCatalogCache();
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ models: ["gemini-helium", "gemini-4-hydrogen"].flatMap(id => modelsPage(`models/${id}`).models) })));
      try {
        expect((await geminiFreeTransport().models()).every(item => item.available)).toBe(true);
        const task = { id: "t", agentId: "owner", spec: { goal: "x" }, attempts: [] } as never;
        const outcome = await executor.run({ task, workdir: process.cwd(), prompt: "x", brief: "", signal: new AbortController().signal, maxTurns: 3, model: "gemini-4-hydrogen", expectedModel: "gemini-helium", log: () => {}, env: {}, timeoutMs: 1000 } as never);
        expect(outcome).toMatchObject({ ok: false, failureClass: "rate_limited" });
        expect(calls).toEqual(["gemini-4-hydrogen"]);
      } finally { vi.unstubAllGlobals(); }
    });

    it("closes only the model Google refused, till the time Google named, and goes on from the saved turn", async () => {
      vi.stubEnv(GEMINI_FREE_KEY_ENV, FREE_KEY); resetGeminiFreeCatalogCache();
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ models: ["gemini-helium", "gemini-4-hydrogen"].flatMap(id => modelsPage(`models/${id}`).models) })));
      try {
        const list = JSON.stringify({ actions: [{ tool: "list", arguments: {} }], done: false, summary: "смотрю" }), done = JSON.stringify({ actions: [], done: true, summary: "готово" });
        const replies = [{ ok: true, text: list }, { ok: false, error: "Бесплатный Gemini (gemini-helium): 429. Закрыт лимит за сутки, запросы: 20. Google просит подождать 13221s. " }, { ok: true, text: done }];
        const prompts: string[] = [], executor = geminiFreeExecutor({ runText: async (_target, prompt) => { prompts.push(prompt); return replies.shift()!; }, spend: {} as never });
        const task = { id: "t", agentId: "owner", spec: { goal: "x" }, attempts: [], executorState: {} as Record<string, unknown> };
        const run = () => executor.run({ task: task as never, workdir: process.cwd(), prompt: "x", brief: "", signal: new AbortController().signal, maxTurns: 9, model: "gemini-helium", expectedModel: "gemini-helium", log: () => {}, env: {}, timeoutMs: 1000,
          checkpoint: async (state: Record<string, unknown>) => { task.executorState.gemini_free = structuredClone(state); } } as never);
        const refused = await run();
        expect(refused).toMatchObject({ ok: false, failureClass: "rate_limited", quotaScope: "model", model: "gemini-helium" });
        const wait = Date.parse(refused.resetsAt!) - Date.now();
        expect(wait).toBeGreaterThan(13_200_000); expect(wait).toBeLessThan(13_230_000);

        const ledger = new QuotaLedger();
        ledger.recordFailure("gemini_free", { class: "rate_limited", message: refused.message, resetsAt: refused.resetsAt, source: "t", model: refused.model });
        expect(ledger.ownerAvailability("gemini_free", "gemini-helium")).toMatchObject({ usable: false, modelLimit: true, retryAt: refused.resetsAt });
        expect(ledger.ownerAvailability("gemini_free", "gemini-4-hydrogen").usable).toBe(true);

        expect(await run()).toMatchObject({ ok: true, summary: "готово" });
        expect(prompts[2]).toContain("Ход 2."); expect(prompts[2]).toContain("ход 1, list");
        expect(task.executorState.gemini_free).toEqual({ observations: [], turns: 0 });
      } finally { vi.unstubAllGlobals(); }
    });

    it("stays out of api_paid: a free model is never offered as a paid one", async () => {
      const executor = new ApiAgentExecutor("paid", { models: async () => [model], runText: async () => ({ ok: true, text: "{}" }), spend: { reserve: async () => ({ granted: false }), settle: async () => {} } as never });
      const probe = await executor.probe(true);
      expect(probe.installed).toBe(false);
    });
  });
});
