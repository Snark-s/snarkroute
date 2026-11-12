import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { NodeRunner, ProviderUsageEvent } from "@snarkroute/executor";

export const SEGMIND_BASE_URL = "https://api.segmind.com";
export type Modality = "image" | "video" | "audio" | "text";
export type SegmindModel = { id: string; title: string; inputTypes: Modality[]; outputTypes: Modality[]; capabilities: string[]; category?: string; averageCostCredits?: number };
type Options = { fetchImpl?: typeof fetch; apiKey?: string; baseUrl?: string; pollIntervalMs?: number; timeoutMs?: number };
const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const string = (v: unknown): string | undefined => typeof v === "string" && v.trim() ? v.trim() : undefined;
function modalities(value: unknown): Modality[] {
  const values = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return [...new Set(values.map(v => {
    const s = String(v).toLowerCase();
    return s.includes("image") ? "image" : s.includes("video") ? "video" : s.includes("audio") || s.includes("speech") ? "audio" : s.includes("text") || s === "llm" ? "text" : undefined;
  }).filter((v): v is Modality => Boolean(v)))];
}
/** Average provider cost is observational data, NOT a reliable quote or a declaration that inference is free. */
export function parseSegmindModels(data: unknown): SegmindModel[] {
  const rows = Array.isArray(data) ? data : Array.isArray(object(data).models) ? object(data).models as unknown[] : [];
  return rows.flatMap(row => {
    const v = object(row), id = string(v.slug) ?? string(v.id), category = string(v.category);
    if (!id || !/^[a-z0-9][a-z0-9._/-]*$/i.test(id) || id.includes("..")) return [];
    const outputTypes = modalities(v.output);
    if (!outputTypes.length && category) outputTypes.push(...modalities(category.split(/(?=[A-Z])/).join(" ")));
    if (!outputTypes.length) return [];
    const inputTypes = modalities(v.input);
    if (!inputTypes.length) inputTypes.push("text");
    const capabilities = outputTypes.map(m => m + ".generate");
    if (outputTypes.includes("image") && inputTypes.includes("image")) capabilities.push("image.edit", "image.reference");
    return [{ id, title: string(v.name) ?? id, category, inputTypes, outputTypes, capabilities, averageCostCredits: typeof v.average_cost === "number" && v.average_cost >= 0 ? v.average_cost : undefined }];
  });
}
export function createSegmindClient(options: Options = {}) {
  const f = options.fetchImpl ?? fetch;
  const base = (options.baseUrl ?? SEGMIND_BASE_URL).replace(/\/+$/, "");
  const key = () => options.apiKey ?? process.env.SEGMIND_API_KEY?.trim() ?? "";
  const request = async (path: string, init: RequestInit = {}, protectedRequest = true): Promise<Record<string, unknown>> => {
    if (protectedRequest && !key()) throw new Error("SEGMIND_API_KEY is not configured.");
    const response = await f(base + path, { ...init, headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), ...(protectedRequest ? { "x-api-key": key() } : {}) } });
    const result = object(await response.json().catch(() => ({})));
    if (!response.ok) {
      const error = new Error("Segmind HTTP " + response.status);
      if (response.status === 406 || response.status === 402) Object.assign(error, { code: "PROVIDER_INSUFFICIENT_FUNDS" });
      throw error;
    }
    return result;
  };
  return {
    async models(): Promise<SegmindModel[]> {
      const all: SegmindModel[] = [];
      for (let offset = 0; offset < 1500; offset += 100) {
        const page = await request("/models?limit=100&offset=" + offset, {}, false);
        all.push(...parseSegmindModels(page));
        const count = Array.isArray(page.models) ? page.models.length : 0;
        if (!count || (!page.has_more && (page.total === undefined || offset + count >= Number(page.total)))) break;
      }
      return [...new Map(all.map(m => [m.id, m])).values()];
    },
    async generate(slug: string, payload: Record<string, unknown>, signal?: AbortSignal, onSubmitted?: (id: string) => void | Promise<void>) {
      if (!/^[a-z0-9][a-z0-9._/-]*$/i.test(slug) || slug.includes("..")) throw new Error("Invalid Segmind model slug.");
      let job: Record<string, unknown>;
      try { job = await request("/v2/" + slug, { method: "POST", body: JSON.stringify(payload), signal }); }
      catch (error) {
        if (error instanceof TypeError || signal?.aborted) throw Object.assign(new Error("Segmind submit outcome unknown: inspect provider history before resubmitting."), { code: "PROVIDER_OUTCOME_UNKNOWN" });
        throw error;
      }
      const id = string(job.request_id);
      if (!id || !/^[a-z0-9-]{8,80}$/i.test(id)) throw Object.assign(new Error("Segmind submission has no request_id; do not resubmit blindly."), { code: "PROVIDER_OUTCOME_UNKNOWN" });
      await onSubmitted?.(id);
      const end = Date.now() + (options.timeoutMs ?? 900_000);
      while (Date.now() < end) {
        if (signal?.aborted) throw Object.assign(new Error("Segmind job " + id + " may still be running."), { code: "PROVIDER_OUTCOME_UNKNOWN" });
        const status = await request("/v2/requests/" + id + "/status", { signal });
        if (status.status === "COMPLETED") {
          const result = await request("/v2/requests/" + id, { signal });
          if (result.status !== "COMPLETED") throw new Error("Segmind response incomplete for job " + id);
          return { id, result };
        }
        if (status.status === "FAILED") throw new Error("Segmind job " + id + " failed (inspect Generations for details).");
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, options.pollIntervalMs ?? 5000);
          const abort = () => { clearTimeout(timer); reject(Object.assign(new Error("Segmind job " + id + " still running."), { code: "PROVIDER_OUTCOME_UNKNOWN" })); };
          signal?.addEventListener("abort", abort, { once: true });
        });
      }
      throw Object.assign(new Error("Segmind job " + id + " timed out; recover through GET /v2/requests/" + id), { code: "PROVIDER_OUTCOME_UNKNOWN" });
    }
  };
}
let catalog: { until: number; models: SegmindModel[] } | undefined;
let pending: Promise<SegmindModel[]> | undefined;
export function listSegmindModels(options: Options = {}): Promise<SegmindModel[]> {
  if (options.fetchImpl || options.baseUrl) return createSegmindClient(options).models();
  if (catalog && Date.now() < catalog.until) return Promise.resolve(catalog.models);
  pending ??= createSegmindClient(options).models().then(models => { catalog = { until: Date.now() + 600_000, models }; return models; }).finally(() => { pending = undefined; });
  return pending;
}
const mediaUrl = (v: unknown): string | undefined => string(v) ?? string(object(v).url) ?? string(object(v).path) ?? string(object(v).originalUrl);
export function segmindResultUrls(data: Record<string, unknown>, kind: Modality): string[] {
  const raw = kind === "image" ? data.images : kind === "video" ? data.video : data.audio;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return [...new Set([...list.map(mediaUrl), mediaUrl(data.output)].filter((s): s is string => Boolean(s?.startsWith("https://"))))];
}
async function persist(url: string, kind: Modality, directory: string, id: string, f: typeof fetch) {
  const uri = new URL(url);
  if (uri.protocol !== "https:" || uri.hostname !== "images.segmind.com") throw new Error("Unexpected Segmind result host.");
  const response = await f(url, { redirect: "error" });
  if (!response.ok) throw new Error("Segmind download HTTP " + response.status);
  const mime = response.headers.get("content-type")?.split(";")[0] || (kind === "video" ? "video/mp4" : "image/jpeg");
  const ext = ({ "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "video/mp4": ".mp4", "audio/mpeg": ".mp3", "audio/wav": ".wav" } as Record<string,string>)[mime] ?? ".bin";
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > (kind === "video" ? 300 : 50) * 1024 * 1024) throw new Error("Segmind asset exceeds size limit.");
  const folder = join(directory, "assets");
  await mkdir(folder, { recursive: true });
  const filename = "segmind-" + id + "-" + randomUUID().slice(0, 8) + ext;
  const path = join(folder, filename);
  await writeFile(path, bytes);
  return { path, filename, mimeType: mime, originalUrl: url, sizeBytes: bytes.length };
}
export function createSegmindNodeRunner(kind: Modality, options: Options = {}): NodeRunner {
  const client = createSegmindClient(options);
  return async ({ node, params, inputs, context }) => {
    const model = string(params.providerModelId) ?? string(params.model);
    const prompt = string(params.prompt) ?? string(inputs.prompt);
    if (!model || !prompt) throw new Error("Segmind requires a model slug and prompt.");
    const body: Record<string, unknown> = { prompt };
    const excluded = new Set(["model", "providerModelId", "provider", "executionProvider", "providerMode", "routingPolicy", "images", "image", "segmindParameters", "promptBase64"]);
    for (const [k, v] of Object.entries({ ...params, ...object(params.segmindParameters) })) {
      if (excluded.has(k) || k === "prompt" || /key|token|secret|password/i.test(k)) continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") body[k.replace(/[A-Z]/g, s => "_" + s.toLowerCase())] = v;
    }
    const image = mediaUrl(params.image) ?? mediaUrl(Array.isArray(inputs.images) ? inputs.images[0] : inputs.images);
    if (image) {
      if (image.startsWith("https://") || image.startsWith("data:image/")) body.image = image;
      else {
        const bytes = await readFile(image);
        if (bytes.byteLength > 20 * 1024 * 1024) throw new Error("Segmind source image exceeds 20MiB.");
        const mime = image.toLowerCase().endsWith(".png") ? "png" : "jpeg";
        body.image = "data:image/" + mime + ";base64," + bytes.toString("base64");
      }
    }
    const { id, result } = await client.generate(model, body, context.signal, job => context.reportProgress?.(0.05, "provider_job:" + job));
    const credits = object(result.metrics).cost;
    const usage: ProviderUsageEvent = { provider: "segmind", model, providerModel: model, nodeId: node.id, nodeType: node.type, externalId: id, status: "succeeded", actualCost: null, actualCostCurrency: null, pricingSource: "segmind_actual_credits", metrics: { segmindCredits: credits } };
    const provenance = { provider: "segmind", model, requestId: id };
    const shared = { provider: "segmind", model, providerJobId: id, actualCost: null, actualCostCurrency: null, raw: result };
    if (kind === "text") {
      const text = string(result.output) ?? string(object(result.output).text);
      if (!text) throw new Error("Segmind text response was empty.");
      return { output: { ...shared, text }, providerUsage: usage, provenance, logs: ["Segmind job " + id + " completed."] };
    }
    const urls = segmindResultUrls(result, kind);
    if (!urls.length) throw new Error("Segmind response did not contain a " + kind + " URL.");
    const assets = await Promise.all(urls.map(url => persist(url, kind, context.outputDirectory, id, options.fetchImpl ?? fetch)));
    const output = kind === "video" ? { ...shared, video: assets[0], videos: assets } : kind === "audio" ? { ...shared, audio: assets[0], audios: assets } : { ...shared, image: assets[0], images: assets };
    return { output, providerUsage: usage, provenance, logs: ["Segmind job " + id + " completed."] };
  };
}
