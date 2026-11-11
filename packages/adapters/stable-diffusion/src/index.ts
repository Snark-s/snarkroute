import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { NodeRunner } from "@snarkroute/executor";

export const STABLE_DIFFUSION_PROVIDER = "stable_diffusion";

export type StableDiffusionTxt2ImgInput = {
  prompt: string;
  negativePrompt?: string;
  model: string;
  width?: number;
  height?: number;
  steps?: number;
  cfgScale?: number;
  samplerName?: string;
  seed?: number;
  batchSize?: number;
  extra?: Record<string, unknown>;
};

export function createStableDiffusionClient(options: { baseUrl?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {}) {
  if (!options.baseUrl) throw new Error("Stable Diffusion baseUrl must come from the service registry.");
  const baseUrl = options.baseUrl.replace(/\/$/, "");
  if (new URL(baseUrl).hostname !== "127.0.0.1") throw new Error("Stable Diffusion must use the registered loopback endpoint.");
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    async txt2img(input: StableDiffusionTxt2ImgInput, signal?: AbortSignal) {
      const response = await fetchImpl(`${baseUrl}/sdapi/v1/txt2img`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: input.prompt, negative_prompt: input.negativePrompt ?? "", width: input.width ?? 512, height: input.height ?? 512,
          steps: input.steps ?? 20, cfg_scale: input.cfgScale ?? 7, sampler_name: input.samplerName, seed: input.seed ?? -1,
          batch_size: input.batchSize ?? 1, ...(input.extra ?? {}), override_settings: { sd_model_checkpoint: input.model },
          override_settings_restore_afterwards: true
        }), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? 30 * 60_000)]) : AbortSignal.timeout(options.timeoutMs ?? 30 * 60_000)
      });
      if (!response.ok) throw new Error(`AUTOMATIC1111 txt2img failed (${response.status}): ${(await response.text()).slice(0, 800)}`);
      const body = await response.json() as { images?: string[]; info?: string };
      if (!Array.isArray(body.images) || !body.images.length) throw new Error("AUTOMATIC1111 returned no images.");
      return { images: body.images.map(image => Buffer.from(image.replace(/^data:image\/\w+;base64,/, ""), "base64")), info: parseInfo(body.info) };
    }
  };
}

export function createStableDiffusionNodeRunner(options: Parameters<typeof createStableDiffusionClient>[0] = {}): NodeRunner {
  const client = createStableDiffusionClient(options);
  return async ({ node, params, inputs, context }) => {
    const prompt = String(params.prompt ?? inputs.prompt ?? "").trim();
    const model = String(params.providerModelId ?? params.model ?? "").trim();
    if (!prompt) throw new Error("Stable Diffusion txt2img requires a prompt.");
    if (!model) throw new Error("Stable Diffusion txt2img requires a live checkpoint model id.");
    const generated = await client.txt2img({
      prompt, model, negativePrompt: string(params.negativePrompt), width: number(params.width), height: number(params.height),
      steps: number(params.steps), cfgScale: number(params.cfgScale ?? params.cfg), samplerName: string(params.samplerName), seed: number(params.seed), batchSize: number(params.batchSize),
      extra: { ...(params.alwaysonScripts ? { alwayson_scripts: params.alwaysonScripts } : {}),
        ...(params.scriptName ? { script_name: params.scriptName, script_args: params.scriptArgs ?? [] } : {}) }
    }, context.signal);
    const assetsDir = join(context.outputDirectory, "assets");
    await mkdir(assetsDir, { recursive: true });
    const images = await Promise.all(generated.images.map(async (bytes, index) => {
      const filename = `${node.id}-${index + 1}.png`; const path = join(assetsDir, filename); await writeFile(path, bytes);
      return { path, localPath: path, filename, mimeType: "image/png", sizeBytes: bytes.byteLength };
    }));
    return {
      output: { image: images[0], images, provider: STABLE_DIFFUSION_PROVIDER, model, info: generated.info, estimatedCost: 0, actualCost: 0 },
      provenance: { provider: STABLE_DIFFUSION_PROVIDER, model, endpoint: "AUTOMATIC1111 /sdapi/v1/txt2img" },
      providerUsage: { provider: STABLE_DIFFUSION_PROVIDER, model, nodeId: node.id, nodeType: node.type, status: "succeeded", estimatedCost: 0, actualCost: 0, pricingHint: "local-inference-zero-api-cost" }
    };
  };
}

function parseInfo(value: string | undefined): Record<string, unknown> { try { return value ? JSON.parse(value) as Record<string, unknown> : {}; } catch { return { raw: value }; } }
function string(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value.trim() : undefined; }
function number(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
