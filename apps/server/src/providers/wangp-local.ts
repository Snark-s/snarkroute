import { copyFile, mkdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { NodeRunner } from "@snarkroute/executor";
import { normalizeProviderModelToV1Input } from "@snarkroute/model-catalog/dist/v1/index.js";
import { currentOpsContext } from "../agent-ops/context";
import {
  WANGP_PROVIDER, WANGP_RUNTIME_ID, callWangpTool, registerWangpRuntime, wangpConfig, wangpResultMediaPaths,
  wangpStatus, wangpWeightsReady, withWangpSession, type WangpModel, type WangpSession
} from "../services/wangp-local";
import { listWangpTextToVideoModels } from "../services/wangp-local";

/** One entry of the live catalog: a WanGP text-to-video model and whether its weights are here. */
export type WangpCatalogModel = WangpModel & { ready: boolean; reason?: string };

type CatalogCache = {
  at: number;
  models: WangpCatalogModel[];
  /** Models WanGP refuses to run from text alone (they demand reference media), with its own words. */
  refused?: Array<{ modelType: string; reason: string }>;
  reason?: string;
};
let catalogCache: CatalogCache | undefined;
let catalogProbe: Promise<CatalogCache> | undefined;
const CATALOG_TTL_MS = 10 * 60_000;

export function resetWangpCatalogCacheForTests(): void {
  catalogCache = undefined;
  catalogProbe = undefined;
}

/**
 * Live discovery, cached for ten minutes: the child process starts only for the probe (initialize,
 * tools/list, wangp_models, wangp_validate — no weights, no GPU) and exits as soon as it answers.
 */
export async function wangpCatalog(): Promise<CatalogCache> {
  registerWangpRuntime();
  if (catalogCache && Date.now() - catalogCache.at < CATALOG_TTL_MS) return catalogCache;
  catalogProbe ??= probeCatalog().then(value => { catalogCache = value; return value; }).finally(() => { catalogProbe = undefined; });
  return catalogProbe;
}

async function probeCatalog(): Promise<CatalogCache> {
  const status = await wangpStatus();
  if (!status.available) return { at: Date.now(), models: [], reason: status.reason ?? "WanGP недоступен" };
  try {
    return await withWangpSession(async session => {
      const declared = await listWangpTextToVideoModels(session);
      const models: WangpCatalogModel[] = [];
      const refused: Array<{ modelType: string; reason: string }> = [];
      for (const model of declared) {
        const readiness = await wangpWeightsReady(session, model.modelType);
        // A model that needs reference media is not a text-to-video model here, whatever it declares.
        if (!readiness.supported) { refused.push({ modelType: model.modelType, reason: readiness.reason ?? "модель не принимает запрос только из текста" }); continue; }
        models.push({ ...model, ready: readiness.ready, reason: readiness.reason });
      }
      return { at: Date.now(), models, refused };
    }, { keepAlive: false });
  } catch (error) {
    return { at: Date.now(), models: [], reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Model Catalog V1 entries. A model whose weights are not on this computer stays `unavailable`
 * with the reason, so it is visible for setup but never chosen automatically.
 */
export async function wangpModelsForCatalogV1() {
  const catalog = await wangpCatalog();
  return catalog.models.map(model => normalizeProviderModelToV1Input({
    provider: WANGP_PROVIDER,
    providerModelId: model.modelType,
    displayName: `WanGP · ${model.name}`,
    inputTypes: ["text"],
    outputTypes: ["video"],
    capabilities: ["video.generate"],
    roles: ["generator"],
    availability: {
      status: model.ready ? "available" : "unavailable",
      source: "live",
      configured: true,
      reason: model.ready ? undefined : model.reason ?? catalog.reason
    },
    metadata: {
      local: true,
      family: "wangp",
      resourceDemand: "heavy",
      runtimeId: WANGP_RUNTIME_ID,
      providerEndpoint: "wangp.mcp.stdio",
      fps: model.fps,
      framesMinimum: model.framesMinimum,
      framesMaximum: model.framesMaximum,
      framesSteps: model.framesSteps,
      resolutionBudget: model.resolutionBudget
    }
  }));
}

export type WangpGenerationSettings = {
  model_type: string;
  prompt: string;
  resolution: string;
  video_length: number;
  seed: number;
};

/** Settings for one generation, clamped to the limits this installation declares for the model. */
export function wangpGenerationSettings(model: WangpCatalogModel, input: { prompt: string; width?: number; height?: number; frames?: number; seed?: number }): WangpGenerationSettings {
  const budget = model.resolutionBudget && model.resolutionBudget > 0 ? model.resolutionBudget : 480 * 272;
  let width = clampDimension(input.width ?? 480);
  let height = clampDimension(input.height ?? 272);
  if (width * height > budget) {
    const scale = Math.sqrt(budget / (width * height));
    width = clampDimension(Math.floor(width * scale));
    height = clampDimension(Math.floor(height * scale));
  }
  const steps = model.framesSteps && model.framesSteps > 0 ? model.framesSteps : 4;
  const minimum = model.framesMinimum ?? 5;
  const maximum = model.framesMaximum ?? 97;
  const requested = Number.isFinite(input.frames) ? Number(input.frames) : minimum + steps * 5;
  const aligned = minimum + Math.round(Math.max(0, Math.min(maximum, requested) - minimum) / steps) * steps;
  return {
    model_type: model.modelType,
    prompt: input.prompt,
    resolution: `${width}x${height}`,
    video_length: Math.max(minimum, Math.min(maximum, aligned)),
    seed: Number.isSafeInteger(input.seed) ? Number(input.seed) : -1
  };
}

function clampDimension(value: number): number {
  const rounded = Math.round(Math.max(64, Math.min(1920, value)) / 16) * 16;
  return Math.max(64, rounded);
}

/**
 * Text-to-video through WanGP's own MCP: admission first (GPU/RAM reserve and the owner's computer
 * mode via the `wangp` runtime lease), then one bounded generation, then the file copied next to
 * the other Model Gateway results. A local engine still reports cost and provenance: both zero.
 */
export function createWangpVideoRunner(): NodeRunner {
  return async ({ node, params, context }) => {
    const prompt = String(params.prompt ?? "").trim();
    if (!prompt || prompt.length > 8000) throw new Error("WanGP: нужен текст запроса от 1 до 8000 символов.");
    const requested = String(params.providerModelId ?? params.model ?? "").trim();
    if (!requested) throw new Error("WanGP: не указана модель.");

    const catalog = await wangpCatalog();
    const model = catalog.models.find(item => item.modelType === requested);
    if (!model) throw new Error(`WanGP: модель ${requested} не объявлена этой установкой${catalog.reason ? ` (${catalog.reason})` : ""}.`);
    if (!model.ready) throw new Error(`WanGP: ${model.name} не запускается — ${model.reason ?? "веса не скачаны"}. Нужна явная загрузка весов.`);

    const ops = currentOpsContext();
    if (ops.origin === "agent") {
      const { agentOpsInstance } = await import("../agent-ops");
      const instance = await agentOpsInstance();
      if (instance && !instance.registry.policyForAgent(ops.agentId).canUseHeavyGpu) throw new Error("WanGP: политика агента запрещает тяжёлую работу на видеокарте.");
    }

    const settings = wangpGenerationSettings(model, {
      prompt,
      width: optionalNumber(params.width),
      height: optionalNumber(params.height),
      frames: optionalNumber(params.frames ?? params.videoLength),
      seed: optionalNumber(params.seed)
    });
    const config = wangpConfig();
    const { withLocalRuntimeLease } = await import("../agent-ops");
    return withLocalRuntimeLease(WANGP_RUNTIME_ID, model.modelType, async () => {
      if (context.signal?.aborted) throw new Error("WanGP: запрос отменён.");
      const startedAt = Date.now();
      await context.reportProgress?.(0.1, `WanGP · ${model.name}`);
      const job = await withWangpSession(async (session: WangpSession) => callWangpTool(
        session,
        "wangp_generate",
        { settings, wait: true, timeout_s: Math.round(config.generationTimeoutMs / 1000), request_id: `snarkroute-${context.runId ?? node.id}-${settings.seed}` },
        config.generationTimeoutMs + 60_000
      ), { signal: context.signal });

      const result = job.result && typeof job.result === "object" ? job.result as Record<string, unknown> : undefined;
      if (job.status !== "done" || result?.success !== true) {
        throw new Error(`WanGP не выдал видео: ${String(job.status ?? "состояние неизвестно")}${wangpFailure(result)}`);
      }
      const [source] = wangpResultMediaPaths(job, config);
      if (!source) throw new Error("WanGP отчитался об успехе, но файла видео в своих выходных папках не назвал.");
      const size = (await stat(source)).size;
      if (size < 1024) throw new Error("WanGP: файл видео пуст или слишком мал.");

      await mkdir(context.outputDirectory, { recursive: true });
      const filename = `wangp-${randomUUID()}${extensionOf(source)}`;
      const target = join(context.outputDirectory, filename);
      await copyFile(source, target);
      const video = { path: target, localPath: target, filename, mimeType: mimeTypeOf(source), sizeBytes: size };
      const elapsedSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
      return {
        output: { video, videos: [video], provider: WANGP_PROVIDER, model: model.modelType, estimatedCost: 0, actualCost: 0 },
        provenance: {
          provider: WANGP_PROVIDER,
          model: model.modelType,
          modelName: model.name,
          engine: "WanGP MCP (stdio, offline)",
          apiVersion: config.enabled ? "2.1" : undefined,
          sourceVideo: basename(source),
          settings,
          elapsedSeconds,
          jobElapsedSeconds: optionalNumber(job.elapsed_seconds)
        },
        providerUsage: {
          provider: WANGP_PROVIDER, model: model.modelType, nodeId: node.id, nodeType: node.type,
          status: "succeeded", estimatedCost: 0, actualCost: 0, pricingHint: "local-inference-zero-api-cost"
        }
      };
    });
  };
}

/** WanGP v2.1 puts the reason into `errors[]`; without it the owner would see a bare "error". */
export function wangpFailure(result?: Record<string, unknown>): string {
  const errors = Array.isArray(result?.errors) ? result.errors as Array<{ message?: unknown }> : [];
  const text = [result?.error, ...errors.map(item => item?.message)].filter(value => typeof value === "string" && value.trim()).join("; ");
  return text ? ` · ${text.slice(0, 800)}` : "";
}

function optionalNumber(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function extensionOf(path: string): string {
  const match = /\.[a-z0-9]+$/i.exec(path);
  return match ? match[0].toLowerCase() : ".mp4";
}

function mimeTypeOf(path: string): string {
  const extension = extensionOf(path);
  return extension === ".webm" ? "video/webm" : extension === ".mkv" ? "video/x-matroska" : extension === ".mov" ? "video/quicktime" : "video/mp4";
}
