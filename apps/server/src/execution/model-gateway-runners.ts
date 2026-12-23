import { createExperientialTextNodeRunner } from "../providers/experiential";
import { createNvidiaNemotronTextNodeRunner } from "../providers/nvidia-nim";
import { createLocalOpenAiTextNodeRunner } from "../providers/local-openai";
import { createNativeFlux3NodeRunner, FLUX3_NATIVE_MODEL_ID } from "../providers/flux3-native";
import { createHfZeroGpuRunner } from "../providers/hf-zerogpu";
import { createQwenEditNodeRunner, QWEN_EDIT_MODEL_ID, QWEN_EDIT_PROVIDER } from "../providers/qwen-edit-local";
import { createStableDiffusionNodeRunner, STABLE_DIFFUSION_PROVIDER } from "@snarkroute/stable-diffusion";
import { ensureStableDiffusionOnline, stableDiffusionConfig } from "../services/stable-diffusion-local";
import { withLocalRuntimeLease } from "../agent-ops";
import { createClaudeSubscriptionTextNodeRunner } from "../providers/claude-subscription";
import { CLAUDE_SUBSCRIPTION_PROVIDER, isClaudeSubscriptionModelRef } from "../services/claude-subscription";
import { createChatGptSubscriptionTextNodeRunner } from "../providers/chatgpt-subscription";
import { CHATGPT_SUBSCRIPTION_PROVIDER, isChatGptSubscriptionModelRef } from "../services/chatgpt-subscription";
import { readFile } from "node:fs/promises";
import type { PricingQuote } from "@snarkroute/core";
import { resolveNodePricing, type NodeRunner, type PricingBreakdown } from "@snarkroute/executor";
import { createGeminiLlmNodeRunner, createNanoBanana2NodeRunner, estimateGeminiPricingQuote, NANO_BANANA_2_DEFAULT_MODEL, readLocalGeminiPricingConfig, type GeminiLocalPricingConfig } from "@snarkroute/gemini";
import {
  createModelResolver,
  createOpenRouterImageNodeRunner,
  createOpenRouterTextNodeRunner,
  estimateOpenRouterPricingQuote,
  readOpenRouterModelCatalogCache,
  resolutionMetadata,
  type ModelMapping,
  type OpenRouterModelInfo,
  type ProviderMode
} from "@snarkroute/openrouter";
import { createPolzaImageNodeRunner, createPolzaTextNodeRunner, estimatePolzaPricingQuote, POLZA_IMAGE_DEFAULT_MODEL, POLZA_TEXT_DEFAULT_MODEL, POLZA_VIDEO_DEFAULT_MODEL, type PolzaModelInfo } from "@snarkroute/polza";
import { createRuTronixTextNodeRunner, estimateRuTronixPricingQuote } from "@snarkroute/rutronix";
import { createKieNodeRunner, estimateKiePricingQuote, listDocumentedKieModels } from "@snarkroute/kie";
import { createSegmindNodeRunner } from "@snarkroute/segmind";
import { getEffectivePricingState } from "../billing/pricing-service";

type ResolvedPricingQuote = Omit<PricingQuote, "confidence"> & {
  confidence: PricingBreakdown["pricingConfidence"];
  pricingConfidence: PricingBreakdown["pricingConfidence"];
  pricingBreakdown: PricingBreakdown;
  finalCredits: number;
  free: boolean;
};
type PricingCatalog = {
  provider: string;
  fetchedAt: string;
  expiresAt: string;
  source: string;
  sourceUrl: string | null;
  models: Record<string, { currency: string; pricing: Record<string, unknown>; raw?: Record<string, unknown> }>;
  warnings: string[];
};
import { openRouterCatalogCachePath, openRouterMappingsPath } from "../server-paths";
import { isGeminiEnabled, isGeminiFreeEnabled, isOpenRouterEnabled } from "../services/env";
import { createGeminiFreeTextNodeRunner, geminiFreePricingQuote, GeminiFreeUnavailableError, GEMINI_FREE_MISSING_KEY_MESSAGE, GEMINI_FREE_MODEL, GEMINI_FREE_PROVIDER } from "../providers/gemini-free";
import { assertModelInvocationPolicy, ModelRoutingPolicyError, modelRoutingPolicy, recordModelProviderFailure, SUBSCRIPTION_PROVIDERS } from "../services/model-routing-policy";

export function guardProviderRunner(provider: string, runner: NodeRunner): NodeRunner {
  return async input => {
    // Adapters execute either field, so every model identifier handed to the runner must be permitted.
    const models = [...new Set([stringValue(input.params.providerModelId), stringValue(input.params.model)].filter((model): model is string => Boolean(model)))];
    for (const model of models.length ? models : ["unknown"]) await assertModelInvocationPolicy(provider, model, input.params, input.node.type);
    try { return await runner(input); }
    catch (error) { recordModelProviderFailure(provider, error); throw error; }
  };
}

export async function loadModelRouteMappings(): Promise<ModelMapping[]> {
  const parsed = JSON.parse(await readFile(openRouterMappingsPath, "utf8")) as { models?: unknown };
  return Array.isArray(parsed.models) ? parsed.models.filter((entry): entry is ModelMapping => Boolean(entry && typeof entry === "object" && typeof (entry as ModelMapping).id === "string")) : [];
}

/** Subscription failures that make automatic routing pick another model instead of failing the node. */
const SUBSCRIPTION_FALLBACK_CODES = new Set(["SUBSCRIPTION_LIMIT_REACHED", "MODEL_UNAVAILABLE", "NOT_LOGGED_IN", "NOT_SUBSCRIPTION", "CLI_NOT_INSTALLED", "PROVIDER_DISABLED"]);

export function createRemoteTextNodeRunner(modelResolver: ReturnType<typeof createModelResolver>): NodeRunner {
  const openRouterRunner = guardProviderRunner("openrouter", createOpenRouterTextNodeRunner({ modelResolver }));
  const rawOpenRouterRunner = guardProviderRunner("openrouter", createOpenRouterTextNodeRunner());
  const geminiRunner = guardProviderRunner("gemini", createGeminiLlmNodeRunner());
  const geminiFreeRunner = guardProviderRunner(GEMINI_FREE_PROVIDER, createGeminiFreeTextNodeRunner());
  const polzaRunner = guardProviderRunner("polza", createPolzaTextNodeRunner());
  const segmindRunner = guardProviderRunner("segmind", createSegmindNodeRunner("text"));
  const nvidiaRunner = guardProviderRunner("nvidia", createNvidiaNemotronTextNodeRunner());
  const rutronixRunner = guardProviderRunner("rutronix", createRuTronixTextNodeRunner());
  const localOpenAiRunner = createLocalOpenAiTextNodeRunner();
  const claudeSubscriptionRunner = guardProviderRunner(CLAUDE_SUBSCRIPTION_PROVIDER, createClaudeSubscriptionTextNodeRunner());
  const chatGptSubscriptionRunner = guardProviderRunner(CHATGPT_SUBSCRIPTION_PROVIDER, createChatGptSubscriptionTextNodeRunner());
  const dispatch = async (input: Parameters<NodeRunner>[0]) => {
    let params = decodeOpaquePromptParams(input.params);
    let executionProvider = stringValue(params.executionProvider ?? params.provider);
    const auto = (!executionProvider || executionProvider === "auto") && providerModeParam(params.providerMode) === "auto";
    if (auto) {
      const { loadLiveModelCatalogV1 } = await import("../routes/models");
      const { modelOptionsForNodeV1 } = await import("../services/model-catalog-v1");
      const { selectSemanticModelOptionV1 } = await import("../services/semantic-model-selection");
      const requestedModel = stringValue(params.model);
      const images = input.inputs.images ?? params.images;
      const selection = await selectSemanticModelOptionV1(modelOptionsForNodeV1("ai.text", await loadLiveModelCatalogV1("ai.text")), {
        nodeType: "ai.text", prompt: stringValue(params.prompt) ?? stringValue(input.inputs.prompt),
        inputs: { text: true, image: Array.isArray(images) ? images.length : images ? 1 : 0 },
        manualModelRef: requestedModel && requestedModel !== "text.default" ? requestedModel : undefined,
        routingPolicy: modelRoutingPolicy(params.routingPolicy)
      });
      if (!selection.selection) throw new ModelRoutingPolicyError(selection.errorCode ?? "NO_PERMITTED_MODEL_ROUTE", selection.trace.policyReasons.join("; "));
      executionProvider = selection.selection.provider;
      params = { ...params, model: selection.selection.storedModelId, executionProvider, providerModelId: selection.selection.providerModelId };
    }
    const providerModelId = stringValue(params.providerModelId);
    // Before any slash-model check: subscription ids contain "/" and must never fall through to OpenRouter.
    if (executionProvider === CLAUDE_SUBSCRIPTION_PROVIDER || isClaudeSubscriptionModelRef(providerModelId) || !executionProvider && isClaudeSubscriptionModelRef(stringValue(params.model))) {
      const modelRef = isClaudeSubscriptionModelRef(providerModelId) ? providerModelId : stringValue(params.model);
      return claudeSubscriptionRunner({ ...input, params: { ...params, executionProvider: CLAUDE_SUBSCRIPTION_PROVIDER, providerModelId: modelRef, model: params.model ?? modelRef } });
    }
    if (executionProvider === CHATGPT_SUBSCRIPTION_PROVIDER || isChatGptSubscriptionModelRef(providerModelId) || !executionProvider && isChatGptSubscriptionModelRef(stringValue(params.model))) {
      const modelRef = isChatGptSubscriptionModelRef(providerModelId) ? providerModelId : stringValue(params.model);
      return chatGptSubscriptionRunner({ ...input, params: { ...params, executionProvider: CHATGPT_SUBSCRIPTION_PROVIDER, providerModelId: modelRef, model: params.model ?? modelRef } });
    }
    if (executionProvider === "local_openai") {
      const localModelId = providerModelId ?? stringValue(params.model);
      return localOpenAiRunner({ ...input, params: { ...params, model: params.model, providerModelId: localModelId } });
    }
    if (executionProvider === "experiential") return guardProviderRunner("experiential", createExperientialTextNodeRunner())({ ...input, params: { ...params, model: providerModelId ?? params.model } });
    if (executionProvider === "kie") return guardProviderRunner("kie", createKieNodeRunner("text.generate"))({ ...input, params: { ...params, model: providerModelId ?? params.model } });
    if (executionProvider === "openrouter" && providerModelId) return rawOpenRouterRunner({ ...input, params: { ...params, model: providerModelId, providerMode: "openrouter" } });
    if (executionProvider === "polza" && providerModelId) return polzaRunner({ ...input, params: { ...params, model: providerModelId } });
    if (executionProvider === "segmind") return segmindRunner({ ...input, params: { ...params, model: providerModelId ?? params.model } });
    if (executionProvider === "nvidia") return nvidiaRunner({ ...input, params: { ...params, model: providerModelId ?? params.model } });
    // Free channel first and on its own: a missing key or a spent free quota fails here, it never falls through to the
    // paid Gemini branch below (fail-closed, D-17).
    if (executionProvider === GEMINI_FREE_PROVIDER) {
      if (!isGeminiFreeEnabled()) throw new GeminiFreeUnavailableError(GEMINI_FREE_MISSING_KEY_MESSAGE);
      const freeModelId = providerModelId ?? GEMINI_FREE_MODEL;
      return geminiFreeRunner({ ...input, params: { ...params, model: freeModelId, providerModelId: freeModelId } });
    }
    if (executionProvider === "gemini" && providerModelId) return geminiRunner({ ...input, params: { ...params, model: providerModelId } });
    const providerMode = providerModeParam(params.providerMode);
    const requestedModel = stringValue(params.model);
    const modelId = !requestedModel || requestedModel === "text.default" ? process.env.OPENROUTER_DEFAULT_MODEL || "text.default" : requestedModel;
    if (modelId.startsWith("rutronix:")) return rutronixRunner({ ...input, params: { ...params, model: modelId.slice("rutronix:".length) } });
    if (modelId.includes("/") && providerMode !== "direct") return rawOpenRouterRunner({ ...input, params: { ...params, model: modelId, providerMode } });
    const resolution = modelResolver({ task: "text", modelId, providerMode });
    if (resolution.provider === "openrouter") return openRouterRunner({ ...input, params: { ...params, model: modelId, providerMode } });
    if (resolution.provider === "direct" && resolution.directProvider === "gemini") {
      return geminiRunner({ ...input, params: { ...params, model: resolution.model } });
    }
    throw new Error(resolution.provider === "direct" ? "Direct provider is not configured." : "Local provider is not available.");
  };
  return async (input) => {
    let attemptInput = input;
    for (let attempt = 0; ; attempt += 1) {
      try { return await dispatch(attemptInput); }
      catch (error) {
        // Automatic routing only: when a subscription's quota runs out (or it is logged out), the catalog
        // already marks it unavailable. The first retry skips just the failed model, so the other
        // subscription can answer; the second leaves the subscription tier (never paid without permission).
        const params = decodeOpaquePromptParams(attemptInput.params);
        const executionProvider = stringValue(params.executionProvider ?? params.provider);
        const auto = (!executionProvider || executionProvider === "auto") && providerModeParam(params.providerMode) === "auto";
        if (!auto || attempt >= 2 || !(error instanceof ModelRoutingPolicyError) || !SUBSCRIPTION_PROVIDERS.has(error.providerId ?? "")
          || !SUBSCRIPTION_FALLBACK_CODES.has(error.code)) throw error;
        const policy = modelRoutingPolicy(params.routingPolicy);
        const failedRef = typeof error.details.modelRef === "string" ? `model://${error.providerId}/${error.details.modelRef}` : undefined;
        const next = attempt === 0 && failedRef
          ? { ...policy, excludeModelRefs: [...(policy.excludeModelRefs ?? []), failedRef] }
          : { ...policy, subscriptionModels: "exclude" as const };
        input.context.log(`${error.providerId} unavailable (${error.code}); automatic routing falls back to the next permitted model.`, input.node.id);
        attemptInput = { ...attemptInput, params: { ...attemptInput.params, routingPolicy: next } };
      }
    }
  };
}

export function decodeOpaquePromptParams(params: Record<string, unknown>): Record<string, unknown> {
  const encoded = stringValue(params.promptBase64);
  if (!encoded) return params;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw new Error("Invalid opaque prompt encoding.");
  const { promptBase64: _promptBase64, ...rest } = params;
  return { ...rest, prompt: Buffer.from(encoded, "base64").toString("utf8") };
}

export function createRemoteImageNodeRunner(modelResolver: ReturnType<typeof createModelResolver>): NodeRunner {
  const geminiRunner = guardProviderRunner("gemini", createNanoBanana2NodeRunner());
  const openRouterRunner = guardProviderRunner("openrouter", createOpenRouterImageNodeRunner({ modelResolver }));
  const polzaRunner = guardProviderRunner("polza", createPolzaImageNodeRunner());
  const segmindRunner = guardProviderRunner("segmind", createSegmindNodeRunner("image"));
  const localFlux3Runner = createNativeFlux3NodeRunner();
  const localQwenEditRunner = createQwenEditNodeRunner();
  const stableDiffusionRunner = createStableDiffusionNodeRunner({ baseUrl: stableDiffusionConfig().baseUrl });
  const hfZeroGpuImageRunner = guardProviderRunner("hf_zerogpu", createHfZeroGpuRunner("image"));
  return async (input) => {
    const executionProvider = stringValue(input.params.executionProvider ?? input.params.provider);
    const providerModelId = stringValue(input.params.providerModelId) ?? stringValue(input.params.model) ?? "image.nano-banana";
    if (executionProvider === "hf_zerogpu") return hfZeroGpuImageRunner({ ...input, params: { ...input.params, providerModelId } });
    if (executionProvider === "flux3_native" || providerModelId === FLUX3_NATIVE_MODEL_ID) return localFlux3Runner(input);
    if (executionProvider === QWEN_EDIT_PROVIDER || providerModelId === QWEN_EDIT_MODEL_ID) return localQwenEditRunner(input);
    if (executionProvider === STABLE_DIFFUSION_PROVIDER) {
      await assertModelInvocationPolicy(STABLE_DIFFUSION_PROVIDER, providerModelId, input.params, input.node.type);
      return withLocalRuntimeLease("stable_diffusion", providerModelId, async () => {
        await ensureStableDiffusionOnline();
        return stableDiffusionRunner({ ...input, params: { ...input.params, providerModelId, model: providerModelId } });
      });
    }
    if (executionProvider === "kie") {
      const model = listDocumentedKieModels().find((entry) => entry.id === providerModelId);
      const hasImages = Array.isArray(input.params.images) && input.params.images.length > 0 || Array.isArray(input.inputs.images) && input.inputs.images.length > 0;
      const capability = hasImages && model?.capabilities.includes("image.edit") ? "image.edit" : model?.capabilities.includes("image.generate") ? "image.generate" : "image.edit";
      return guardProviderRunner("kie", createKieNodeRunner(capability))({ ...input, params: { ...input.params, model: providerModelId, providerModelId } });
    }
    if (executionProvider === "gemini" && providerModelId.startsWith("gemini-")) {
      if (!isGeminiEnabled()) throw new Error("Direct Gemini API credentials are missing.");
      return geminiRunner({ ...input, params: { ...input.params, model: providerModelId, providerModelId } });
    }
    if (executionProvider === "polza") return polzaRunner({ ...input, params: { ...input.params, model: providerModelId } });
    if (executionProvider === "segmind") return segmindRunner({ ...input, params: { ...input.params, model: providerModelId } });
    const providerMode = providerModeParam(input.params.providerMode);
    const modelId = providerModelId;
    const cachedCatalog = await readOpenRouterModelCatalogCache(openRouterCatalogCachePath);
    const cachedModel = cachedCatalog?.models.find((model) => model.id === modelId);
    if (cachedModel && !openRouterModelSupportsImage(cachedModel)) throw new Error("This model is not available for image generation.");
    if (cachedModel && openRouterModelSupportsImage(cachedModel) && providerMode !== "direct") {
      if (!isOpenRouterEnabled()) throw new Error("OpenRouter is selected, but OpenRouter is not configured.");
      const catalogBackedRunner = guardProviderRunner("openrouter", createOpenRouterImageNodeRunner({
        modelResolver: createModelResolver([catalogImageModelMapping(cachedModel)])
      }));
      return catalogBackedRunner({ ...input, params: { ...input.params, model: modelId, providerMode, pricing: cachedModel.pricing } });
    }
    const resolution = modelResolver({ task: "image", modelId, providerMode });
    if (resolution.provider === "openrouter") {
      if (!isOpenRouterEnabled()) throw new Error("OpenRouter is selected, but OpenRouter is not configured.");
      const model = cachedCatalog?.models.find((entry) => entry.id === resolution.model);
      return openRouterRunner({ ...input, params: { ...input.params, model: modelId, providerMode, pricing: model?.pricing } });
    }
    if (resolution.provider === "direct" && resolution.directProvider === "gemini") {
      if (!isGeminiEnabled()) throw new Error("Direct API is selected, but direct provider credentials are missing.");
      const result = await geminiRunner({ ...input, params: { ...input.params, model: resolution.model } });
      const metadata = resolutionMetadata(resolution, {
        requestProvider: resolution.directProvider,
        requestModelSlug: resolution.model,
        estimatedCostStatus: "unknown"
      });
      return {
        ...result,
        output: result.output && typeof result.output === "object" ? { ...(result.output as Record<string, unknown>), metadata, ...metadata } : result.output,
        logs: [...(result.logs ?? []), `Resolved route: ${metadata.resolvedRoute}; fallback: ${metadata.fallbackUsed ? metadata.fallbackReason || "yes" : "no"}`],
        provenance: { ...(result.provenance ?? {}), ...metadata }
      };
    }
    throw new Error(resolution.provider === "direct" ? `Direct API route requires a provider mapping for ${modelId}, but none was found.` : "Local provider is not available.");
  };
}

export type ModelGatewayQuotePreview = {
  selected: ResolvedPricingQuote;
  alternatives: ResolvedPricingQuote[];
  warnings: string[];
};

export async function quoteModelExecutingNode(options: {
  nodeType: string;
  params?: Record<string, unknown>;
  modelResolver: ReturnType<typeof createModelResolver>;
  polzaModels?: PolzaModelInfo[];
  openRouterPricingCatalog?: PricingCatalog | null;
  polzaPricingCatalog?: PricingCatalog | null;
  geminiPricingConfig?: GeminiLocalPricingConfig;
}): Promise<ModelGatewayQuotePreview> {
  const params = options.params ?? {};
  const geminiPricingConfig = options.geminiPricingConfig ?? await readLocalGeminiPricingConfig();
  const openRouterCatalog = await readOpenRouterModelCatalogCache(openRouterCatalogCachePath);
  const openRouterPricing = options.openRouterPricingCatalog;
  const polzaPricing = options.polzaPricingCatalog;
  const pricingState = await getEffectivePricingState();
  const warnings: string[] = [];

  if (options.nodeType === "ai.image.generate") {
    const providerMode = providerModeParam(params.providerMode);
    const modelId = stringValue(params.model) || "image.nano-banana";
    const cachedModel = openRouterCatalog?.models.find((model) => model.id === modelId);
    if (cachedModel && !openRouterModelSupportsImage(cachedModel)) {
      warnings.push("Cached OpenRouter model does not advertise image output support.");
    }
    if (cachedModel && openRouterModelSupportsImage(cachedModel) && providerMode !== "direct") {
      const selected = openRouterQuote(modelId, cachedModel.id, "image.generate", params, pricingForModel(openRouterPricing, cachedModel.id) ?? cachedModel.pricing, openRouterPricing);
      return { selected: withResolvedPricing(selected, options.nodeType, params, pricingState.providerCatalog), alternatives: directGeminiAlternative(modelId, params, geminiPricingConfig).map((quote) => withResolvedPricing(quote, "gemini.nano-banana-2", params, pricingState.providerCatalog)), warnings };
    }
    try {
      const resolution = options.modelResolver({ task: "image", modelId, providerMode });
      if (resolution.provider === "openrouter") {
        const model = openRouterCatalog?.models.find((entry) => entry.id === resolution.model);
        const selected = openRouterQuote(modelId, resolution.model, "image.generate", params, pricingForModel(openRouterPricing, resolution.model) ?? model?.pricing, openRouterPricing);
        return { selected: withResolvedPricing(selected, options.nodeType, params, pricingState.providerCatalog), alternatives: directGeminiAlternative(modelId, params, geminiPricingConfig).map((quote) => withResolvedPricing(quote, "gemini.nano-banana-2", params, pricingState.providerCatalog)), warnings };
      }
      if (resolution.provider === "direct" && resolution.directProvider === "gemini") {
        const selected = geminiQuote(modelId, resolution.model, "image.generate", params, geminiPricingConfig);
        return { selected: withResolvedPricing(selected, "gemini.nano-banana-2", params, pricingState.providerCatalog), alternatives: openRouterAlternative(modelId, params, openRouterCatalog?.models, openRouterPricing).map((quote) => withResolvedPricing(quote, options.nodeType, params, pricingState.providerCatalog)), warnings };
      }
      warnings.push(resolution.reason ?? "No quoteable provider route was selected.");
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error));
    }
    return { selected: withResolvedPricing(unknownSelected(modelId, "unknown", modelId, "image.generate", params, warnings[0]), options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings };
  }

  if (options.nodeType === "ai.text") {
    const executionProvider = stringValue(params.executionProvider ?? params.provider);
    const providerModelId = stringValue(params.providerModelId) ?? stringValue(params.model) ?? "gpt-5-2";
    if (executionProvider === CLAUDE_SUBSCRIPTION_PROVIDER || isClaudeSubscriptionModelRef(providerModelId)) {
      const quote: PricingQuote = { ...localOpenAiQuote(stringValue(params.model) ?? providerModelId, providerModelId, params), provider: CLAUDE_SUBSCRIPTION_PROVIDER, pricingSource: "subscription",
        breakdown: { requestedParams: Object.keys(params).filter((key) => !/api[_-]?key|token|secret|password/i.test(key)), subscription: true, apiCost: 0 } };
      return { selected: withResolvedPricing(quote, options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings: ["Covered by the Claude subscription quota; no per-request charge."] };
    }
    if (executionProvider === CHATGPT_SUBSCRIPTION_PROVIDER || isChatGptSubscriptionModelRef(providerModelId)) {
      const quote: PricingQuote = { ...localOpenAiQuote(stringValue(params.model) ?? providerModelId, providerModelId, params), provider: CHATGPT_SUBSCRIPTION_PROVIDER, pricingSource: "subscription",
        breakdown: { requestedParams: Object.keys(params).filter((key) => !/api[_-]?key|token|secret|password/i.test(key)), subscription: true, apiCost: 0 } };
      return { selected: withResolvedPricing(quote, options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings: ["Covered by the ChatGPT subscription quota; no per-request charge."] };
    }
    if (executionProvider === "local_openai") {
      const quote = localOpenAiQuote(stringValue(params.model) ?? providerModelId, providerModelId, params);
      return { selected: withResolvedPricing(quote, options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings };
    }
    if (executionProvider === "experiential") {
      const quote = unknownSelected(providerModelId, "experiential", providerModelId, "text.generate", params, "Experiential Labs pricing depends on the selected provider waterfall; cost is unknown.");
      return { selected: withResolvedPricing(quote, options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings: quote.warnings ?? [] };
    }

    if (executionProvider === "nvidia") {
      const quote = unknownSelected(providerModelId, "nvidia", providerModelId, "text.generate", params, "NVIDIA NIM trial access is configured, but remaining trial quota and billable pricing are not verified.");
      return { selected: withResolvedPricing(quote, options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings: quote.warnings ?? [] };
    }
    if (executionProvider === "segmind") {
      const quote = unknownSelected(providerModelId, "segmind", providerModelId, "text.generate", params, "Segmind pricing is not quoted by this integration; average cost in credits is not a guaranteed price.");
      return { selected: withResolvedPricing(quote, options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings: quote.warnings ?? [] };
    }
    if (executionProvider === "kie") {
      const quote = estimateKiePricingQuote({ logicalModel: stringValue(params.model), provider: "kie", providerModel: providerModelId, capability: "text.generate", params, inputMetadata: {} });
      return { selected: withResolvedPricing(quote, options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings: quote.warnings ?? [] };
    }
    if (executionProvider === "polza") {
      const pricing = pricingForModel(polzaPricing, providerModelId) ?? options.polzaModels?.find((model) => model.id === providerModelId)?.pricing;
      const quote = estimatePolzaPricingQuote({ logicalModel: stringValue(params.model), provider: "polza", providerModel: providerModelId, capability: "text.generate", params: { ...params, pricing }, inputMetadata: {} });
      return { selected: withResolvedPricing(quote, options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings: quote.warnings ?? [] };
    }
    if (executionProvider === "openrouter") {
      const model = openRouterCatalog?.models.find((entry) => entry.id === providerModelId);
      const quote = openRouterQuote(stringValue(params.model) ?? providerModelId, providerModelId, "text.generate", params, pricingForModel(openRouterPricing, providerModelId) ?? model?.pricing, openRouterPricing);
      return { selected: withResolvedPricing(quote, options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings };
    }
    if (executionProvider === GEMINI_FREE_PROVIDER) {
      // Zero with its provenance, not "unknown": the free channel keeps a cost object like every other provider.
      const quote = geminiFreePricingQuote(providerModelId || GEMINI_FREE_MODEL, stringValue(params.model));
      return { selected: withResolvedPricing(quote, options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings: quote.warnings ?? [] };
    }
    if (executionProvider === "gemini") {
      const quote = geminiQuote(stringValue(params.model) ?? providerModelId, providerModelId, "text.generate", params, geminiPricingConfig);
      return { selected: withResolvedPricing(quote, options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings: quote.warnings ?? [] };
    }
    const providerMode = providerModeParam(params.providerMode);
    const requestedModel = stringValue(params.model);
    const modelId = !requestedModel || requestedModel === "text.default" ? process.env.OPENROUTER_DEFAULT_MODEL || "text.default" : requestedModel;
    if (modelId.startsWith("rutronix:")) {
      const providerModel = modelId.slice("rutronix:".length);
      const quote = estimateRuTronixPricingQuote({ logicalModel: modelId, provider: "rutronix", providerModel, capability: "text.generate", params, inputMetadata: {} });
      return { selected: withResolvedPricing(quote, options.nodeType, { ...params, model: providerModel }, pricingState.providerCatalog), alternatives: [], warnings: ["RuTronix uses a manual route estimate until machine-readable provider pricing is documented."] };
    }
    if (modelId.includes("/") && providerMode !== "direct") {
      const model = openRouterCatalog?.models.find((entry) => entry.id === modelId);
      return { selected: withResolvedPricing(openRouterQuote(modelId, modelId, "text.generate", params, pricingForModel(openRouterPricing, modelId) ?? model?.pricing, openRouterPricing), options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings };
    }
    try {
      const resolution = options.modelResolver({ task: "text", modelId, providerMode });
      if (resolution.provider === "openrouter") {
        const model = openRouterCatalog?.models.find((entry) => entry.id === resolution.model);
        return { selected: withResolvedPricing(openRouterQuote(modelId, resolution.model, "text.generate", params, pricingForModel(openRouterPricing, resolution.model) ?? model?.pricing, openRouterPricing), options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings };
      }
      if (resolution.provider === "direct" && resolution.directProvider === "gemini") {
        return { selected: withResolvedPricing(geminiQuote(modelId, resolution.model, "text.generate", params, geminiPricingConfig), options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings };
      }
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error));
    }
    return { selected: withResolvedPricing(unknownSelected(modelId, "unknown", modelId, "text.generate", params, warnings[0]), options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings };
  }

  if (options.nodeType === "gemini.nano-banana-2") {
    return { selected: withResolvedPricing(geminiQuote("gemini.nano-banana-2", NANO_BANANA_2_DEFAULT_MODEL, "image.generate", params, geminiPricingConfig), options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings };
  }

  if (options.nodeType === "polza.text" || options.nodeType === "polza.image.generate" || options.nodeType === "polza.video.generate") {
    const capability = options.nodeType === "polza.text" ? "text.generate" : options.nodeType === "polza.video.generate" ? "video.generate" : "image.generate";
    const defaultModel = options.nodeType === "polza.text" ? POLZA_TEXT_DEFAULT_MODEL : options.nodeType === "polza.video.generate" ? POLZA_VIDEO_DEFAULT_MODEL : POLZA_IMAGE_DEFAULT_MODEL;
    const modelId = stringValue(params.model) ?? defaultModel;
    const catalogModel = options.polzaModels?.find((model) => model.id === modelId);
    const pricing = pricingForModel(polzaPricing, modelId) ?? catalogModel?.pricing;
    // TODO: route Polza through the logical Model Gateway using the normalized ModelInfo catalog; explicit Polza nodes only are quoted here for now.
    const selected = withCatalogMetadata(
        estimatePolzaPricingQuote({ logicalModel: options.nodeType, provider: "polza", providerModel: modelId, capability, params: { ...params, pricing }, inputMetadata: {} }),
        polzaPricing,
        "Polza pricing catalog is stale; using stale estimate"
      );
    return {
      selected: withResolvedPricing(selected, options.nodeType, params, pricingState.providerCatalog),
      alternatives: [],
      warnings: pricing ? [] : ["No Polza catalog pricing is available for this model."]
    };
  }

  warnings.push(`Node type "${options.nodeType}" does not execute through Model Gateway pricing preview.`);
  return { selected: withResolvedPricing(unknownSelected(options.nodeType, "unknown", options.nodeType, "unknown", params, warnings[0]), options.nodeType, params, pricingState.providerCatalog), alternatives: [], warnings };
}

function withResolvedPricing(quote: PricingQuote, nodeType: string, params: Record<string, unknown>, catalog: Parameters<typeof resolveNodePricing>[0]["catalog"]): ResolvedPricingQuote {
  const pricingBreakdown = resolveNodePricing({
    nodeType,
    provider: quote.provider === "unknown" ? undefined : quote.provider,
    model: quote.providerModel === "unknown" ? undefined : quote.providerModel,
    operation: quote.capability,
    params,
    catalog
  });
  return {
    ...quote,
    confidence: pricingBreakdown.pricingConfidence,
    pricingSource: pricingBreakdown.pricingSource,
    pricingConfidence: pricingBreakdown.pricingConfidence,
    pricingBreakdown,
    finalCredits: pricingBreakdown.finalCredits,
    free: pricingBreakdown.free
  };
}

function openRouterQuote(logicalModel: string, providerModel: string, capability: string, params: Record<string, unknown>, pricing: unknown, catalog?: PricingCatalog | null): PricingQuote {
  const quote = estimateOpenRouterPricingQuote({ logicalModel, provider: "openrouter", providerModel, capability, params: { ...params, pricing }, inputMetadata: {} });
  return catalog ? withCatalogMetadata(quote, catalog, "OpenRouter pricing catalog is stale; using stale estimate") : quote;
}

function geminiQuote(logicalModel: string, providerModel: string, capability: string, params: Record<string, unknown>, localPricingConfig: GeminiLocalPricingConfig): PricingQuote {
  return estimateGeminiPricingQuote({ logicalModel, provider: "gemini", providerModel, capability, params: { ...params, localPricingConfig }, inputMetadata: {} });
}

function localOpenAiQuote(logicalModel: string, providerModel: string, params: Record<string, unknown>): PricingQuote {
  return {
    logicalModel,
    provider: "local_openai",
    providerModel,
    capability: "text.generate",
    estimatedCost: 0,
    currency: "USD",
    pricingSource: "local",
    confidence: "exact",
    unit: "request",
    breakdown: { requestedParams: Object.keys(params).filter((key) => !/api[_-]?key|token|secret|password/i.test(key)), local: true, apiCost: 0 }
  };
}

function directGeminiAlternative(modelId: string, params: Record<string, unknown>, config: GeminiLocalPricingConfig): PricingQuote[] {
  return modelId === "image.nano-banana" ? [geminiQuote(modelId, NANO_BANANA_2_DEFAULT_MODEL, "image.generate", params, config)] : [];
}

function openRouterAlternative(modelId: string, params: Record<string, unknown>, models: OpenRouterModelInfo[] | undefined, catalog?: PricingCatalog | null): PricingQuote[] {
  const model = models?.find((entry) => entry.id === modelId && openRouterModelSupportsImage(entry));
  return model ? [openRouterQuote(modelId, model.id, "image.generate", params, pricingForModel(catalog, model.id) ?? model.pricing, catalog)] : [];
}

function pricingForModel(catalog: PricingCatalog | null | undefined, modelId: string): Record<string, unknown> | undefined {
  return catalog?.models?.[modelId]?.pricing;
}

function withCatalogMetadata(quote: PricingQuote, catalog: PricingCatalog | null | undefined, staleWarning: string): PricingQuote {
  if (!catalog) return quote;
  const fresh = Date.parse(catalog.expiresAt) > Date.now();
  return {
    ...quote,
    pricingSource: quote.estimatedCost === null ? quote.pricingSource : catalog.source,
    pricingStatus: fresh ? "fresh" : "stale",
    pricingUpdatedAt: catalog.fetchedAt || null,
    pricingExpiresAt: catalog.expiresAt || null,
    warnings: [
      ...(quote.warnings ?? []),
      ...(fresh ? [] : [staleWarning]),
      ...(catalog.warnings ?? [])
    ]
  };
}

function unknownSelected(logicalModel: string, provider: string, providerModel: string, capability: string, params: Record<string, unknown>, warning?: string): PricingQuote {
  return {
    logicalModel,
    provider,
    providerModel,
    capability,
    estimatedCost: null,
    currency: null,
    pricingSource: "unknown",
    confidence: "unknown",
    unit: "unknown",
    warnings: warning ? [warning] : undefined,
    breakdown: { requestedParams: Object.keys(params).filter((key) => !/api[_-]?key|token|secret|password/i.test(key)) }
  };
}

function catalogImageModelMapping(model: OpenRouterModelInfo): ModelMapping {
  return {
    id: model.id,
    task: "image",
    label: model.name ? `${model.name} (${model.id})` : model.id,
    provider: model.id.split("/")[0] || "openrouter",
    capabilities: ["image-generation"],
    supportsImageGeneration: "supported",
    openrouterModel: model.id,
    directProvider: null,
    directModel: null,
    status: "supported",
    routeSupport: { openrouter: "supported", direct: "unknown" }
  };
}

function openRouterModelSupportsImage(model: OpenRouterModelInfo): boolean {
  if (isOpenRouterRoutingAlias(model.id)) return false;
  const output = model.architecture?.output_modalities ?? [];
  const modality = model.architecture?.modality ?? "";
  return output.includes("image") || modalityOutputModalities(modality).includes("image");
}

function isOpenRouterRoutingAlias(modelId: string): boolean {
  return modelId === "openrouter/auto";
}

function modalityOutputModalities(modality: string): string[] {
  if (!modality) return [];
  const outputSide = modality.includes("->") ? modality.split("->").pop() ?? "" : modality;
  return outputSide.split(/[,+\s/]+/).map((part) => part.trim().toLowerCase()).filter(Boolean);
}

function providerModeParam(value: unknown): ProviderMode {
  return value === "openrouter" || value === "direct" || value === "local" ? value : "auto";
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() : undefined;
}
