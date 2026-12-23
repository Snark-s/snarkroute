import { createExperientialClient, experientialConfigured } from "../providers/experiential";
import { claudeSubscriptionModelsForCatalogV1 } from "../providers/claude-subscription";
import { chatGptSubscriptionModelsForCatalogV1 } from "../providers/chatgpt-subscription";
import { discoverLocalOpenAiModels } from "../providers/local-openai";
import type { FastifyInstance } from "fastify";
import { readOpenRouterModelCatalogCache, refreshOpenRouterModelCatalog } from "@snarkroute/openrouter";
import { createPolzaClient } from "@snarkroute/polza";
import { listSegmindModels } from "@snarkroute/segmind";
import { geminiModelsForCatalogV1 } from "../providers/gemini-catalog";
import { geminiFreeModelsForCatalogV1 } from "../providers/gemini-free-catalog";
import { listDocumentedKieModels } from "@snarkroute/kie";
import { documentedRuTronixModels } from "@snarkroute/rutronix";
import { createLocalUpscaleWorkerClient } from "@snarkroute/local-upscale";
import { videoUpscaleCatalog } from "../services/video-upscale";
import { telaModelsForCatalogV1 } from "../providers/tela-local";
import { wangpModelsForCatalogV1 } from "../providers/wangp-local";
import { createH3WorkerClient } from "@snarkroute/h3";
import type { ModelOptionForNodeV1, ModelOutputTypeV1, ModelProviderRouteV1, ModelRoleV1, SuppliedModelInputsV1 } from "@snarkroute/model-catalog/dist/v1/index.js";
import { normalizeProviderModelToV1Input, providerParameterDefinitionsV1, providerParameterIOContractV1 } from "@snarkroute/model-catalog/dist/v1/index.js";
import { openRouterCatalogCachePath } from "../server-paths";
import { isPolzaEnabled, isSegmindEnabled } from "../services/env";
import { providerNodeManifests } from "../providers/provider-node-manifests";
import { assembleModelCatalogV1, canonicalModelCatalogV1, configuredUnavailableModelOptionsForNodeV1, fallbackProviderModelsForCatalogV1, modelCompatibilityDebugForNodeV1, modelFamily, modelOptionsForNodeV1, type RawProviderModelV1 } from "../services/model-catalog-v1";
import { selectSemanticModelOptionV1, type SemanticModelSelectionInputV1 } from "../services/semantic-model-selection";
import type { DecisionExecutor } from "@snarkroute/core";
import { registerLocalRuntimesFromModels } from "../services/local-runtime-registry";
import { rememberedProviderModels } from "../services/provider-catalog-memory";
import { listStableDiffusionModels, readStableDiffusionStatus, stableDiffusionConfig } from "../services/stable-diffusion-local";

interface ModelCatalogQuery {
  provider?: string;
  outputType?: string;
  inputType?: string;
  capability?: string;
}

type PolzaCatalogModelType = "chat" | "image" | "video" | "audio" | "embedding";
const defaultCatalogRequestTimeoutMs = 5_000;

export async function registerModelRoutes(app: FastifyInstance, decisionExecutor?: DecisionExecutor) {
app.addHook("onRequest", async (request, reply) => {
  if (request.method !== "GET") return;
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/api/models/v1") {
    // Model Catalog V1: live provider catalogs merged with curated metadata overlays.
    // Curated metadata is not an availability whitelist.
    const models = filterModelsV1(await loadLiveModelCatalogV1(), {
      provider: normalizeQueryValue(url.searchParams.get("provider")),
      outputType: normalizeQueryValue(url.searchParams.get("outputType")),
      inputType: normalizeQueryValue(url.searchParams.get("inputType")),
      capability: normalizeQueryValue(url.searchParams.get("capability"))
    });
    const canonicalModels = canonicalModelCatalogV1(models);
    return reply.send({ ok: true, modelCount: models.length, models, canonicalModelCount: canonicalModels.length, canonicalModels });
  }

  if (url.pathname === "/api/models/executable-generation") {
    const nodeTypes = providerNodeManifests()
      .filter((manifest) => manifest.enabled !== false && manifest.executor?.type === "builtin" && manifest.outputs.some((output) => output.type === "image" || output.type === "video" || output.type === "model"))
      .map((manifest) => manifest.id);
    const catalog = await loadLiveModelCatalogV1();
    const groups = nodeTypes.map((nodeType) => modelOptionsForNodeV1(nodeType, catalog));
    const models = executableGenerationModelsV1(groups.flat());
    reply.header("Cache-Control", "no-store");
    return reply.send({ ok: true, nodeTypes, modelCount: models.length, models });
  }

  const debugNodeType = nodeTypeFromForNodeDebugPath(url.pathname);
  if (debugNodeType) {
    const debug = modelCompatibilityDebugForNodeV1(debugNodeType, await loadLiveModelCatalogV1(), suppliedInputsFromSearchParams(url.searchParams));
    return reply.send({ ok: true, ...debug });
  }

  const nodeType = nodeTypeFromForNodePath(url.pathname);
  if (nodeType) {
    // Available options remain the only semantic/automatic candidates. Explicitly
    // configured offline routes are appended for manual setup and diagnostics.
    const suppliedInputs = suppliedInputsFromSearchParams(url.searchParams);
    const catalog = await loadLiveModelCatalogV1(nodeType);
    const compatibleModels = modelOptionsForNodeV1(nodeType, catalog, suppliedInputs);
    const configuredUnavailableModels = configuredUnavailableModelOptionsForNodeV1(nodeType, catalog, suppliedInputs);
    const semantic = await selectSemanticModelOptionV1(compatibleModels, semanticSelectionInput(nodeType, url.searchParams, suppliedInputs), decisionExecutor);
    const { models: selectedModels, ...semanticSelection } = semantic;
    const availableIds = new Set(selectedModels.map((model) => model.id));
    const models = [...selectedModels, ...configuredUnavailableModels.filter((model) => !availableIds.has(model.id))];
    const query = suppliedInputs ? `?image=${suppliedInputs.image ?? 0}&video=${suppliedInputs.video ?? 0}&audio=${suppliedInputs.audio ?? 0}` : "";
    return reply.send({ ok: true, nodeType, suppliedInputs, modelCount: models.length, familyCount: new Set(models.map((model) => modelFamily(model.providerModelId))).size, diagnosticsUrl: `/api/models/for-node/${encodeURIComponent(nodeType)}/debug${query}`, semanticSelection, models });
  }

  if (url.pathname !== "/api/models") return;
  // Legacy compatibility endpoint for callers that still consume a singular outputType.
  // It is a thin adapter over Model Catalog V1, never a separate static model source.
  const query: ModelCatalogQuery = {
    provider: url.searchParams.get("provider") ?? undefined,
    outputType: url.searchParams.get("outputType") ?? undefined,
    inputType: url.searchParams.get("inputType") ?? undefined,
    capability: url.searchParams.get("capability") ?? undefined
  };
  const requestedOutputType = normalizeQueryValue(query.outputType);
  const legacyOutputType = isModelOutputTypeV1(requestedOutputType) ? requestedOutputType : undefined;
  const models = filterModelsV1(await loadLiveModelCatalogV1(), {
    provider: normalizeQueryValue(query.provider),
    outputType: requestedOutputType,
    inputType: normalizeQueryValue(query.inputType),
    capability: normalizeQueryValue(query.capability)
  }).flatMap((model) => legacyModelFromV1(model, legacyOutputType));

  return reply.send({
    ok: true,
    modelCount: models.length,
    models
  });
});
}

export function executableGenerationModelsV1(models: ModelOptionForNodeV1[]): ModelOptionForNodeV1[] {
  const physicalRoutes = models.flatMap((model) => model.providerRoutes?.length
    ? model.providerRoutes.map((route) => executableProviderRouteModel(model, route))
    : [model]
  ).filter((model) => model.availability.status === "available" && model.availability.configured !== false);
  const deduped = new Map<string, ModelOptionForNodeV1>();
  for (const model of physicalRoutes) {
    const key = [model.provider, model.providerModelId, [...model.outputTypes].sort().join(",")]
      .map((value) => String(value).toLowerCase())
      .join("\u0000");
    const existing = deduped.get(key);
    if (!existing || isProviderNeutralNode(model.nodeType) && !isProviderNeutralNode(existing.nodeType)) {
      deduped.set(key, model);
    }
  }
  return [...deduped.values()];
}

function executableProviderRouteModel(model: ModelOptionForNodeV1, route: ModelProviderRouteV1): ModelOptionForNodeV1 {
  const inputContract = route.ioContract ?? model.ioContract ?? model.inputContract;
  const image = inputContract?.inputs?.find((item) => item.kind === "image");
  const requiredImageInputs = itemMinimum(image);
  const inputRoles = [...new Set([
    ...(image?.roles ?? []),
    ...(image?.slots ?? []).map((slot) => slot.role)
  ])];
  return {
    ...model,
    id: `${model.nodeType}:${model.canonicalModelId ?? model.id}:${route.provider}:${route.providerModelId}`,
    canonicalModelId: model.canonicalModelId ?? model.id,
    provider: route.provider,
    providerModelId: route.providerModelId,
    storedModelId: route.storedModelId,
    executionProvider: route.provider,
    providerRoutes: [route],
    availability: route.availability,
    inputTypes: route.inputTypes,
    outputTypes: route.outputTypes,
    capabilities: route.capabilities,
    roles: rolesForCapabilities(route.capabilities),
    parameters: route.parameters,
    pricing: route.pricing,
    ioContract: inputContract,
    inputContract,
    requiredImageInputs,
    maximumImageInputs: image?.maxItems,
    optionalImageInputs: image ? image.maxItems === undefined ? undefined : Math.max(0, image.maxItems - requiredImageInputs) : 0,
    inputRoles,
    runnableWithSuppliedInputs: (inputContract?.inputs ?? []).every((item) =>
      !["image", "video", "audio"].includes(item.kind) || itemMinimum(item) === 0
    ),
    metadata: {
      ...(model.metadata ?? {}),
      ...(route.metadata ?? {}),
      ...(route.constraints ? { providerConstraints: route.constraints } : {})
    }
  };
}

function rolesForCapabilities(capabilities: ModelOptionForNodeV1["capabilities"]): ModelRoleV1[] {
  const roles: ModelRoleV1[] = [];
  if (capabilities.some((capability) => capability.endsWith(".generate"))) roles.push("generator");
  if (capabilities.includes("image.edit")) roles.push("editor");
  if (capabilities.includes("image.upscale") || capabilities.includes("video.upscale")) roles.push("upscaler");
  return roles;
}

function itemMinimum(item: { minItems?: number; required?: boolean } | undefined): number {
  return item?.minItems ?? (item?.required ? 1 : 0);
}

function isProviderNeutralNode(nodeType: string): boolean {
  return nodeType === "ai.image.generate" || nodeType === "ai.video.generate" || nodeType === "ai.3d.generate";
}

function legacyModelFromV1(model: ReturnType<typeof assembleModelCatalogV1>[number], requestedOutputType?: ModelOutputTypeV1) {
  const outputType = requestedOutputType && model.outputTypes.includes(requestedOutputType)
    ? requestedOutputType
    : model.outputTypes[0];
  if (!outputType) return [];
  return [{
    id: model.id,
    provider: model.provider,
    providerModelId: model.providerModelId,
    displayName: model.displayName,
    outputType,
    inputTypes: model.inputTypes,
    iconKey: model.iconKey,
    iconPath: model.iconPath,
    parameters: model.parameters,
    catalogStatus: model.catalogStatus,
    capabilities: model.capabilities,
    aliases: model.aliases,
    metadata: model.metadata
  }];
}

export async function loadLiveModelCatalogV1(nodeType?: string) {
  const polzaTypes = polzaTypesForCatalogV1(nodeType);
  const geminiModels = await geminiModelsForCatalogV1();
  // Separate free channel with its own key and its own provider id: never merged with the paid Gemini routes.
  const geminiFreeModels = nodeType === undefined || nodeType === "ai.text" ? await geminiFreeModelsForCatalogV1() : [];
  const [localOpenAiModels, experientialModels, openRouterModels, polzaModels, localUpscaleModels, localVideoUpscaleModels, h3Models, claudeSubscriptionModels, chatGptSubscriptionModels, stableDiffusionModels, segmindModels, telaModels, wangpModels] = await Promise.all([
    nodeType === undefined || nodeType === "ai.text" ? discoverLocalOpenAiModels() : Promise.resolve([]),
    experientialConfigured() && (nodeType === undefined || nodeType === "ai.text") ? rememberedProviderModels({ id: "experiential", label: "Experiential", types: ["text"] }, () => createExperientialClient().getModels(), modelCatalogRequestTimeoutMs()) : Promise.resolve([]),
    nodeType?.startsWith("polza.") ? Promise.resolve([]) : loadOpenRouterModelsForCatalogV1(),
    isPolzaEnabled() && polzaTypes.length > 0 ? loadPolzaModelsForCatalogV1(polzaTypes).catch(() => []) : Promise.resolve([]),
    nodeType === undefined || nodeType === "local_upscale" ? loadLocalUpscaleModelsForCatalogV1().catch(() => []) : Promise.resolve([]),
    nodeType === undefined || nodeType === "local_video_upscale" ? loadLocalVideoUpscaleModelsForCatalogV1().catch(() => []) : Promise.resolve([]),
    nodeType === undefined || nodeType === "ai.video.generate" || nodeType === "minimax.h3.generate" ? loadH3ModelsForCatalogV1().catch(() => []) : Promise.resolve([]),
    nodeType === undefined || nodeType === "ai.text" ? claudeSubscriptionModelsForCatalogV1().catch(() => []) : Promise.resolve([]),
    nodeType === undefined || nodeType === "ai.text" ? chatGptSubscriptionModelsForCatalogV1().catch(() => []) : Promise.resolve([]),
    nodeType === undefined || nodeType === "ai.image.generate" ? loadStableDiffusionModelsForCatalogV1().catch(() => []) : Promise.resolve([]),
    isSegmindEnabled() && (nodeType === undefined || ["ai.text", "ai.image.generate", "ai.video.generate", "ai.audio.generate"].includes(nodeType))
      ? rememberedProviderModels({ id: "segmind", label: "Segmind", types: ["text", "image", "video", "audio"] }, () => listSegmindModels(), modelCatalogRequestTimeoutMs()).then(models => models.map(m => ({ id: m.id, title: m.title, inputTypes: m.inputTypes, outputTypes: m.outputTypes, capabilities: m.capabilities, availability: { status: "available" as const, source: "live" as const, configured: true }, metadata: { source: "segmind_live_catalog", averageCostCredits: m.averageCostCredits } }))).catch(() => [])
      : Promise.resolve([]),
    nodeType === undefined || nodeType === "ai.video.generate" ? telaModelsForCatalogV1().catch(() => []) : Promise.resolve([]),
    nodeType === undefined || nodeType === "ai.video.generate" ? wangpModelsForCatalogV1().catch(() => []) : Promise.resolve([])
  ]);
  const kieModels = nodeType === undefined || nodeType === "ai.text" || nodeType === "ai.image.generate" || nodeType === "ai.video.generate"
    ? documentedKieModelsForCatalogV1()
    : [];
  const catalog = assembleModelCatalogV1({
    localOpenAiModels,
    experientialModels,
    openRouterModels,
    polzaModels,
    segmindModels,
    localUpscaleModels,
    localVideoUpscaleModels,
    kieModels,
    rutronixModels: nodeType === undefined || nodeType === "ai.text" ? documentedRuTronixModels() : [],
    fallbackModels: [...geminiModels, ...geminiFreeModels, ...fallbackProviderModelsForCatalogV1().filter(model => model.provider !== "gemini" || model.providerModelId === "image.nano-banana"), ...h3Models, ...claudeSubscriptionModels, ...chatGptSubscriptionModels, ...stableDiffusionModels, ...telaModels, ...wangpModels]
  });
  registerLocalRuntimesFromModels(catalog);
  return catalog;
}

async function loadStableDiffusionModelsForCatalogV1(): Promise<import("@snarkroute/model-catalog/dist/v1/index.js").ProviderModelInfoV1[]> {
  const config = stableDiffusionConfig();
  if (!config.enabled) return [];
  if (!(await readStableDiffusionStatus()).online) return [];
  const models = await listStableDiffusionModels();
  const parameters = {
    prompt: { type: "string", required: true }, negativePrompt: { type: "string" },
    width: { type: "integer", default: 512, min: 64, max: 2048, step: 8 }, height: { type: "integer", default: 512, min: 64, max: 2048, step: 8 },
    steps: { type: "integer", default: 20, min: 1, max: 150 }, cfgScale: { type: "number", default: 7, min: 1, max: 30 },
    seed: { type: "integer", default: -1 }, samplerName: { type: "string" },
    alwaysonScripts: { type: "object", description: "Installed WebUI extension arguments, for example ControlNet." }
  };
  return models.map(model => normalizeProviderModelToV1Input({
    provider: "stable_diffusion",
    providerModelId: model.title,
    displayName: model.modelName || model.title,
    inputTypes: ["text"],
    outputTypes: ["image"],
    capabilities: ["image.generate"],
    availability: { status: "available", source: "live", configured: true },
    ioContract: providerParameterIOContractV1(parameters, ["text"], ["image"]),
    metadata: { provider: "stable_diffusion", local: true, filename: model.filename, hash: model.hash,
      providerParameterDefinitions: providerParameterDefinitionsV1(parameters),
      localRuntime: { id: "stable_diffusion", endpoint: config.baseUrl, demand: "heavy", claimsOnStart: true } }
  }));
}

async function loadH3ModelsForCatalogV1(): Promise<import("@snarkroute/model-catalog/dist/v1/index.js").ProviderModelInfoV1[]> {
  const hosted = process.env.FAL_KEY?.trim() ? [
    normalizeProviderModelToV1Input({
      provider: "minimax-h3",
      providerModelId: "h3_max_turbo",
      displayName: "H3 Max Turbo · fast preview (fal)",
      canonicalModelId: "h3:h3_max_turbo",
      inputTypes: ["text", "image", "audio"],
      outputTypes: ["video"],
      capabilities: ["video.generate"],
      roles: ["generator"],
      availability: { status: "available", source: "live", configured: true },
      metadata: hostedH3Metadata("h3_max_turbo", "preview", false)
    }),
    normalizeProviderModelToV1Input({
      provider: "minimax-h3",
      providerModelId: "h3_max",
      displayName: "H3 Max · motion and camera check (fal)",
      canonicalModelId: "h3:h3_max",
      inputTypes: ["text", "image", "video", "audio"],
      outputTypes: ["video"],
      capabilities: ["video.generate", "video.reference"],
      roles: ["generator"],
      availability: { status: "available", source: "live", configured: true },
      metadata: hostedH3Metadata("h3_max", "motion-check", true)
    })
  ] : [];
  if (!process.env.H3_WORKER_URL?.trim() || !process.env.H3_WORKER_SERVICE_TOKEN?.trim()) return hosted;
  const response = await withTimeout(createH3WorkerClient({ timeoutMs: modelCatalogRequestTimeoutMs() }).models(), modelCatalogRequestTimeoutMs()).catch(() => ({ models: [] }));
  return [...hosted, ...response.models.map((model) => normalizeProviderModelToV1Input({
    provider: "minimax-h3",
    providerModelId: model.id,
    displayName: model.display_name,
    canonicalModelId: `h3:${model.variant}`,
    inputTypes: ["text", "image", "video"],
    outputTypes: ["video"],
    capabilities: ["video.generate", ...(model.reference_modes?.includes("ref2va") ? ["video.reference"] : [])],
    roles: ["generator"],
    availability: model.weights_installed
      ? { status: "available", source: "live", configured: true }
      : { status: "unavailable", source: "live", configured: true, reason: "Model weights are not installed in the H3 worker." },
    metadata: {
      ...model,
      family: "h3",
      style: model.style_transfer_verified === true,
      audio: true,
      providerParameterDefinitions: [
        { id: "duration", label: "Duration", type: "number", default: 5, min: 4, max: 15, step: 1 },
        { id: "aspectRatio", label: "Aspect ratio", type: "select", default: "auto", options: ["auto", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"].map((value) => ({ value })) },
        { id: "inferenceSteps", label: "Steps", type: "number", default: model.default_steps, min: model.minimum_steps, max: model.maximum_steps },
      ]
    }
  }))];
}

function hostedH3Metadata(variant: "h3_max" | "h3_max_turbo", productionRole: string, nativeCamera: boolean) {
  return {
    family: "h3",
    variant,
    provenanceOwner: "fal",
    upstreamModel: "MiniMaxAI/MiniMax-H3",
    officialMiniMaxWeights: false,
    productionRole,
    nativeCamera,
    style: false,
    audio: true,
    providerParameterDefinitions: [
      { id: "duration", label: "Duration", type: "number", default: 5, min: 4, max: 15, step: 1 },
      { id: "aspectRatio", label: "Aspect ratio", type: "select", default: "16:9", options: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"].map((value) => ({ value })) },
      { id: "resolution", label: "Resolution", type: "select", default: variant === "h3_max_turbo" ? "480P" : "768P", options: ["480P", "768P", "1080P"].map((value) => ({ value })) }
    ]
  };
}

function documentedKieModelsForCatalogV1(): RawProviderModelV1[] {
  return listDocumentedKieModels().map((model) => ({
    id: model.id,
    title: model.title,
    canonicalModelId: model.canonicalModelId,
    inputTypes: model.inputTypes,
    outputTypes: model.outputTypes,
    capabilities: model.capabilities,
    availability: { status: "available", source: "curated", configured: Boolean(process.env.KIE_API_KEY?.trim()) },
    providerConstraints: model.constraints,
    top_provider: { parameters: Object.fromEntries(model.parameters.map((parameter) => [String(parameter.id), parameterDefinitionToProviderSchema(parameter)])) }
  }));
}

function parameterDefinitionToProviderSchema(parameter: Record<string, unknown>): Record<string, unknown> {
  return {
    type: parameter.type === "select" ? "string" : parameter.type,
    default: parameter.default,
    enum: Array.isArray(parameter.options) ? parameter.options.map((option) => typeof option === "object" && option ? String((option as Record<string, unknown>).value) : String(option)) : undefined,
    min: parameter.min,
    max: parameter.max,
    step: parameter.step,
    required: parameter.required
  };
}

async function loadLocalUpscaleModelsForCatalogV1(): Promise<RawProviderModelV1[]> {
  const client = createLocalUpscaleWorkerClient();
  if (!client.configured) return [];
  const capabilities = await withTimeout(client.capabilities(), modelCatalogRequestTimeoutMs());
  return capabilities.models.map((model) => ({
    id: model.id,
    name: model.display_name,
    type: "image",
    inputTypes: ["image"],
    outputTypes: ["image"],
    capabilities: ["image.upscale"],
    availability: model.weights_installed
      ? { status: "available", source: "live", configured: true }
      : { status: "unavailable", source: "live", configured: true, reason: "Model weights are not installed in the local worker." },
    top_provider: {
      parameters: {
        image: { type: "string", required: true, min: 1, max: 1, description: "Source image" },
        scale: { type: "integer", default: model.scale_factor, enum: [model.scale_factor], required: true },
        tile_size: { type: "integer", default: model.recommended_tile_size, min: 64, max: 2048, step: 16 },
        tile_overlap: { type: "integer", default: 32, min: 0, max: 256, step: 1 },
        device: { type: "string", default: "auto", enum: ["auto", "cuda", "cpu"] }
      }
    },
    metadata: model
  }));
}

async function loadLocalVideoUpscaleModelsForCatalogV1(): Promise<RawProviderModelV1[]> {
  const capabilities = await videoUpscaleCatalog();
  return capabilities.models.map((model) => ({
    id: model.id,
    name: model.display_name,
    type: "video",
    inputTypes: ["video"],
    outputTypes: ["video"],
    capabilities: ["video.upscale"],
    availability: model.weights_installed && capabilities.runtimeInstalled && process.platform === "win32"
      ? { status: "available", source: "live", configured: true }
      : { status: "unavailable", source: "live", configured: true, reason: "Local Windows CUDA runtime or model weights are not installed." },
    top_provider: {
      parameters: {
        video: { type: "string", required: true, min: 1, max: 1, description: "Source video" },
        scale: { type: "integer", default: model.native_scale, enum: [model.native_scale], required: true },
        device: { type: "string", default: "cuda", enum: ["cuda"] },
        output_codec: { type: "string", default: "libx264", enum: ["libx264"] },
        output_container: { type: "string", default: "mp4", enum: ["mp4"] },
        crf: { type: "integer", default: 18, min: 0, max: 51 },
        chunk_size: { type: "integer", default: model.recommended_chunk_size, min: 1, max: 120 },
        overlap_frames: { type: "integer", default: model.recommended_overlap_frames, min: 0, max: model.context_frames > 1 ? 16 : 0 },
        audio_handling: { type: "string", default: "copy", enum: ["copy", "drop"] },
        ...(model.spatial_tiling_supported ? {
          tile_size: { type: "integer", default: model.recommended_tile_size ?? 256, min: 64, max: 2048, step: 16 },
          tile_overlap: { type: "integer", default: 32, min: 0, max: 256, step: 1 }
        } : {})
      }
    },
    metadata: model
  }));
}

async function loadOpenRouterModelsForCatalogV1(): Promise<RawProviderModelV1[]> {
  const cache = await readOpenRouterModelCatalogCache(openRouterCatalogCachePath).catch(() => null);
  if (cache?.models?.length) return cache.models as RawProviderModelV1[];
  const refreshed = await refreshOpenRouterModelCatalog({ cachePath: openRouterCatalogCachePath }).catch(() => null);
  return (refreshed?.models ?? []) as RawProviderModelV1[];
}

const POLZA_TYPE_WORDS: Record<PolzaCatalogModelType, string> = { chat: "текст", image: "изображения", video: "видео", audio: "аудио", embedding: "эмбеддинги" };
async function loadPolzaModelsForCatalogV1(types: PolzaCatalogModelType[]): Promise<RawProviderModelV1[]> {
  const client = createPolzaClient();
  const timeoutMs = modelCatalogRequestTimeoutMs();
  const groups = await Promise.all(types.map((type) => rememberedProviderModels({ id: `polza-${type}`, label: `Polza, ${POLZA_TYPE_WORDS[type]}`, types: [type === "chat" ? "text" : type] }, () => client.getModels(type), timeoutMs)));
  return dedupeById(groups.flat()) as RawProviderModelV1[];
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Model catalog request timed out after ${timeoutMs}ms.`)), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function modelCatalogRequestTimeoutMs(): number {
  const configured = Number(process.env.MODEL_CATALOG_REQUEST_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0
    ? Math.min(configured, 30_000)
    : defaultCatalogRequestTimeoutMs;
}

function polzaTypesForCatalogV1(nodeType?: string): PolzaCatalogModelType[] {
  if (nodeType === "polza.image.generate") return ["image"];
  if (nodeType === "polza.text") return ["chat"];
  if (nodeType === "polza.video.generate") return ["video"];
  // Shared AI nodes use registered fallbacks for Polza. Avoid a live provider
  // catalog round-trip on every selector request; provider-native nodes still
  // load the full live catalog above.
  if (nodeType?.startsWith("ai.")) return [];
  return ["chat", "image", "video", "audio", "embedding"];
}

function filterModelsV1<T extends {
  provider: string;
  outputTypes: string[];
  inputTypes: string[];
  capabilities: string[];
}>(
  models: T[],
  filters: { provider?: string; outputType?: string; inputType?: string; capability?: string }
): T[] {
  return models.filter((model) => {
    if (filters.provider && model.provider !== filters.provider) return false;
    if (filters.outputType && !model.outputTypes.includes(filters.outputType)) return false;
    if (filters.inputType && !model.inputTypes.includes(filters.inputType)) return false;
    if (filters.capability && !model.capabilities.includes(filters.capability)) return false;
    return true;
  });
}

function nodeTypeFromForNodePath(pathname: string): string | undefined {
  const prefix = "/api/models/for-node/";
  if (!pathname.startsWith(prefix)) return undefined;
  const encoded = pathname.slice(prefix.length);
  if (!encoded || encoded.includes("/")) return undefined;
  return decodeURIComponent(encoded);
}

function nodeTypeFromForNodeDebugPath(pathname: string): string | undefined {
  const suffix = "/debug";
  if (!pathname.endsWith(suffix)) return undefined;
  return nodeTypeFromForNodePath(pathname.slice(0, -suffix.length));
}

function suppliedInputsFromSearchParams(searchParams: URLSearchParams): SuppliedModelInputsV1 | undefined {
  if (!["image", "video", "audio"].some((kind) => searchParams.has(kind))) return undefined;
  return {
    image: inputCount(searchParams.get("image")),
    video: inputCount(searchParams.get("video")),
    audio: inputCount(searchParams.get("audio"))
  };
}

function semanticSelectionInput(
  nodeType: string,
  searchParams: URLSearchParams,
  suppliedInputs: SuppliedModelInputsV1 | undefined
): SemanticModelSelectionInputV1 {
  const prompt = normalizeQueryValue(searchParams.get("prompt"));
  const operation = engineOperations.has(searchParams.get("operation") ?? "")
    ? searchParams.get("operation") as SemanticModelSelectionInputV1["operation"]
    : undefined;
  const imageRoles = (searchParams.get("imageRoles") ?? "")
    .split(",")
    .map((role) => role.trim())
    .filter(Boolean);
  const quality = enumQueryValue(searchParams.get("quality"), ["draft", "balanced", "high"]);
  const latency = enumQueryValue(searchParams.get("latency"), ["low", "normal"]);
  const cost = enumQueryValue(searchParams.get("cost"), ["low", "normal"]);
  const durationSeconds = positiveQueryNumber(searchParams.get("durationSeconds"));
  const scale = positiveQueryNumber(searchParams.get("scale"));
  const referenceCount = nonnegativeQueryInteger(searchParams.get("referenceCount"));
  const resolution = normalizeQueryValue(searchParams.get("resolution"));
  return {
    nodeType,
    prompt,
    operation,
    routingPolicy: {
      allowPaid: searchParams.get("allowPaid") === "true",
      localModels: searchParams.get("localModels") === "exclude" ? "exclude" : "allow",
      excludeModelRefs: (searchParams.get("excludeModelRefs") ?? "").split(",").map(ref => ref.trim()).filter(Boolean)
    },
    requiredCapabilities: (searchParams.get("requiredCapabilities") ?? "").split(",").map(capability => capability.trim()).filter(Boolean) as SemanticModelSelectionInputV1["requiredCapabilities"],
    manualModelRef: normalizeQueryValue(searchParams.get("manualModelRef") ?? searchParams.get("model")),
    inputs: suppliedInputs || prompt || imageRoles.length
      ? { ...(suppliedInputs ?? {}), text: Boolean(prompt), imageRoles: imageRoles.length ? imageRoles : undefined }
      : undefined,
    preferences: quality || latency || cost ? { quality, latency, cost } : undefined,
    constraints: durationSeconds !== undefined || scale !== undefined || referenceCount !== undefined || resolution
      ? { durationSeconds, scale, referenceCount, resolution }
      : undefined
  };
}

const engineOperations = new Set(["generate", "edit", "upscale", "classify", "rank", "extract", "tool_call"]);

function enumQueryValue<const T extends string>(value: string | null, values: readonly T[]): T | undefined {
  return values.includes(value as T) ? value as T : undefined;
}

function positiveQueryNumber(value: string | null): number | undefined {
  const numeric = Number(value);
  return value !== null && Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
}

function nonnegativeQueryInteger(value: string | null): number | undefined {
  const numeric = Number(value);
  return value !== null && Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : undefined;
}

function inputCount(value: string | null): number {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : 0;
}

function dedupeById<T extends { id?: string }>(models: T[]): T[] {
  const seen = new Set<string>();
  return models.filter((model) => {
    const id = typeof model.id === "string" ? model.id : "";
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function normalizeQueryValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const modelOutputTypesV1 = new Set<string>(["text", "image", "video", "audio", "model", "embedding", "json", "unknown"]);

function isModelOutputTypeV1(value: string | undefined): value is ModelOutputTypeV1 {
  return typeof value === "string" && modelOutputTypesV1.has(value);
}
