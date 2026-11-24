import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { NodeRunner } from "@snarkroute/executor";

export const HF_ZEROGPU_PROVIDER = "hf_zerogpu";
export const HF_ZERO_GPU_SPACES = {
  "pi-h3": { repo: "Lakonik/pi-H3", host: "lakonik-pi-h3.hf.space", endpoint: "generate", media: "video" },
  "flow-dppo-flux2": { repo: "hugging-apps/flow-dppo-flux2", host: "hugging-apps-flow-dppo-flux2.hf.space", endpoint: "generate", media: "image" }
} as const;
export type HfZeroGpuModel = keyof typeof HF_ZERO_GPU_SPACES;
type Media = "video" | "image";
type Fetcher = typeof fetch;
const MAX_DOWNLOAD_BYTES = 60 * 1024 * 1024;
const MAX_INPUT_BYTES = 12 * 1024 * 1024;
const sharedQuota = { blockedUntil: 0, reason: "", lastFailure: "" };

export class HfZeroGpuError extends Error {
  constructor(public readonly code: "QUOTA_EXHAUSTED" | "PROVIDER_UNAVAILABLE" | "INVALID_RESPONSE" | "INVALID_INPUT", message: string) {
    super(message); this.name = "HfZeroGpuError";
  }
}

export function hfZeroGpuStatus(now = Date.now()) {
  return {
    provider: HF_ZEROGPU_PROVIDER,
    authentication: "anonymous-only",
    apiCost: 0,
    quotaScope: "shared across all Hugging Face ZeroGPU Spaces",
    quotaReset: "24 hours after first GPU use; exact anonymous reset timestamp unknown",
    availableForSubmission: now >= sharedQuota.blockedUntil,
    quotaBlockedUntil: sharedQuota.blockedUntil ? new Date(sharedQuota.blockedUntil).toISOString() : null,
    quotaBlockedReason: sharedQuota.reason || null,
    spaces: Object.entries(HF_ZERO_GPU_SPACES).map(([modelId, space]) => ({ modelId, repo: space.repo, media: space.media, host: space.host })),
    note: "Availability is verified at request time. Anonymous limits are shared; no paid tokens are sent."
  };
}

type Probe = { modelId: HfZeroGpuModel; repo: string; running: boolean; zeroGpu: boolean; apiAvailable: boolean; checkedAt: string; reason?: string };
let probeCache: { expires: number; entries: Probe[] } | undefined;

/** Read-only metadata and /config probe. Never invokes GPU and never sends credentials. */
export async function probeHfZeroGpuSpaces(fetcher: Fetcher = fetch, now = Date.now()): Promise<Probe[]> {
  if (fetcher === fetch && probeCache && now < probeCache.expires) return probeCache.entries;
  const entries = await Promise.all(Object.entries(HF_ZERO_GPU_SPACES).map(async ([modelId, space]): Promise<Probe> => {
    const result: Probe = { modelId: modelId as HfZeroGpuModel, repo: space.repo, running: false, zeroGpu: false,
      apiAvailable: false, checkedAt: new Date(now).toISOString() };
    try {
      const metadata = await fetcher("https://huggingface.co/api/spaces/" + space.repo, { redirect: "error", signal: AbortSignal.timeout(8_000) });
      if (!metadata.ok) { result.reason = "HF metadata HTTP " + metadata.status; return result; }
      const data = await metadata.json() as { disabled?: boolean; runtime?: { stage?: string; hardware?: { current?: string } } };
      result.running = data.disabled !== true && data.runtime?.stage === "RUNNING";
      result.zeroGpu = String(data.runtime?.hardware?.current ?? "").startsWith("zero-");
      if (!result.running || !result.zeroGpu) {
        result.reason = "Space is not currently on running ZeroGPU hardware";
        return result;
      }
      const configResponse = await fetcher("https://" + space.host + "/config", { redirect: "error", signal: AbortSignal.timeout(8_000) });
      if (!configResponse.ok) { result.reason = "Space /config HTTP " + configResponse.status; return result; }
      const config = await configResponse.json() as { dependencies?: Array<{ api_name?: string }> };
      result.apiAvailable = Boolean(config.dependencies?.some(d => d.api_name === space.endpoint));
      if (!result.apiAvailable) result.reason = "Expected Gradio API endpoint not found";
    } catch (error) { result.reason = error instanceof Error ? error.message.slice(0, 180) : "Probe failed"; }
    return result;
  }));
  if (fetcher === fetch) probeCache = { entries, expires: now + 3 * 60_000 };
  return entries;
}

export function safeHfFileUrl(host: string, candidate: string): string {
  if (!Object.values(HF_ZERO_GPU_SPACES).some(space => space.host === host)) {
    throw new HfZeroGpuError("INVALID_RESPONSE", "Space host is not allowlisted.");
  }
  if (typeof candidate !== "string" || candidate.length > 4096) throw new HfZeroGpuError("INVALID_RESPONSE", "Invalid Space output URL.");
  const url = new URL(candidate, "https://" + host);
  if (url.protocol !== "https:" || url.host !== host || !url.pathname.startsWith("/gradio_api/file=")
      || url.username || url.password || url.hash || url.search) {
    throw new HfZeroGpuError("INVALID_RESPONSE", "Space output URL is outside the approved Gradio file endpoint.");
  }
  return url.toString();
}

function timeoutSignal(signal?: AbortSignal, ms = 180_000): AbortSignal {
  const deadline = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

function checkQuota(message: string, status: number): never {
  if (status === 429 || /quota|limit exceeded|zeroGPU runs limit|exceeded your ZeroGPU/i.test(message)) {
    // A conservative shared cooldown, not a claim about the provider's actual reset time.
    sharedQuota.blockedUntil = Date.now() + 60 * 60_000;
    sharedQuota.reason = message.slice(0, 600);
    sharedQuota.lastFailure = new Date().toISOString();
    throw new HfZeroGpuError("QUOTA_EXHAUSTED", "Hugging Face ZeroGPU guest quota exhausted. No automatic retries; next recheck in about 1 hour, actual reset unknown. " + message.slice(0, 250));
  }
  throw new HfZeroGpuError("PROVIDER_UNAVAILABLE", message.slice(0, 700) || ("HTTP " + status));
}

export function parseGradioSse(text: string): unknown[] {
  if (text.length > 2_000_000) throw new HfZeroGpuError("INVALID_RESPONSE", "Gradio event stream exceeds safety limit.");
  let event = "";
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    if (line.startsWith("data:") && event === "error") {
      const raw = line.slice(5).trim();
      let parsed: unknown = raw;
      try { parsed = JSON.parse(raw) as unknown; } catch {}
      const detail = parsed && typeof parsed === "object" ? parsed as {error?: string; message?: string} : undefined;
      const message = typeof parsed === "string" ? parsed : detail?.error || detail?.message || raw;
      checkQuota(message || "Gradio generation failed", 400);
    }
    if (line.startsWith("data:") && event === "complete") {
      const result = JSON.parse(line.slice(5)) as unknown;
      if (!Array.isArray(result)) throw new HfZeroGpuError("INVALID_RESPONSE", "Gradio returned a malformed result.");
      return result;
    }
  }
  throw new HfZeroGpuError("PROVIDER_UNAVAILABLE", "Gradio ended without a completed result.");
}

function numberIn(value: unknown, fallback: number, min: number, max: number, integer = false): number {
  const n = value == null ? fallback : Number(value);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw new HfZeroGpuError("INVALID_INPUT", "Invalid numerical parameter.");
  }
  return n;
}

async function uploadImage(host: string, path: string, fetcher: Fetcher, signal?: AbortSignal): Promise<string> {
  const full = resolve(path);
  const extension = extname(full).toLowerCase();
  if (![".jpg", ".jpeg", ".png", ".webp"].includes(extension)) throw new HfZeroGpuError("INVALID_INPUT", "Reference must be JPG, PNG or WEBP.");
  const info = await stat(full);
  if (!info.isFile() || info.size < 8 || info.size > MAX_INPUT_BYTES) throw new HfZeroGpuError("INVALID_INPUT", "Reference file is absent or too large.");
  const bytes = await readFile(full);
  const type = extension === ".png" ? "image/png" : extension === ".webp" ? "image/webp" : "image/jpeg";
  const form = new FormData();
  form.append("files", new Blob([bytes], { type }), basename(full));
  const response = await fetcher("https://" + host + "/gradio_api/upload", {
    method: "POST", body: form, signal: timeoutSignal(signal, 45_000), redirect: "error"
  });
  if (!response.ok) checkQuota("HF image upload failed with " + response.status, response.status);
  const result = await response.json() as unknown;
  if (!Array.isArray(result) || typeof result[0] !== "string" || !result[0].startsWith("/tmp/gradio/")) {
    throw new HfZeroGpuError("INVALID_RESPONSE", "Unrecognized Gradio uploaded image path.");
  }
  return result[0];
}

export async function callHfZeroGpu(model: HfZeroGpuModel, prompt: string, options: Record<string, unknown> = {}, deps: {fetcher?: Fetcher; signal?: AbortSignal; referencePath?: string; now?: () => number} = {}) {
  const space = HF_ZERO_GPU_SPACES[model];
  if (!space) throw new HfZeroGpuError("INVALID_INPUT", "Unapproved Hugging Face Space model.");
  const now = deps.now?.() ?? Date.now();
  if (now < sharedQuota.blockedUntil) throw new HfZeroGpuError("QUOTA_EXHAUSTED", "Hugging Face ZeroGPU shared cooldown is active. No repeated request sent.");
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 20_000) throw new HfZeroGpuError("INVALID_INPUT", "Prompt must be 1–20,000 characters.");
  const fetcher = deps.fetcher ?? fetch;
  const signal = deps.signal;
  const seed = numberIn(options.seed, 48321, 0, 2147483647, true);
  const imagePath = deps.referencePath ? await uploadImage(space.host, deps.referencePath, fetcher, signal) : "";
  let data: unknown[];
  if (model === "pi-h3") {
    const ratio = String(options.aspectRatio ?? "16:9");
    if (!["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"].includes(ratio)) throw new HfZeroGpuError("INVALID_INPUT", "Unsupported video aspect ratio.");
    const steps = numberIn(options.steps, 2, 2, 4, true);
    if (steps !== 2 && steps !== 4) throw new HfZeroGpuError("INVALID_INPUT", "pi-H3 only supports 2 or 4 steps.");
    data = [prompt.trim(), seed, false, imagePath, "", ratio, numberIn(options.megapixels, 0.42, 0.25, 1.5),
      numberIn(options.duration, 5, 5, 15), steps, true];
  } else {
    if (imagePath) throw new HfZeroGpuError("INVALID_INPUT", "This Flux.2 Space has no image-reference input.");
    data = [prompt.trim(), seed, false, numberIn(options.steps, 12, 1, 100, true),
      numberIn(options.guidance, 4.0, 1, 20),
      numberIn(options.width, 768, 512, 2048, true), numberIn(options.height, 768, 512, 2048, true)];
  }
  const endpoint = "https://" + space.host + "/gradio_api/call/" + space.endpoint;
  const start = await fetcher(endpoint, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data }), redirect: "error", signal: timeoutSignal(signal, 45_000)
  });
  const payload = await start.text();
  if (!start.ok) checkQuota(payload, start.status);
  let eventId = "";
  try { eventId = (JSON.parse(payload) as {event_id?: string}).event_id || ""; } catch {}
  if (!/^[a-f0-9]{16,80}$/i.test(eventId)) throw new HfZeroGpuError("INVALID_RESPONSE", "Gradio did not return a safe event id.");
  const events = await fetcher(endpoint + "/" + eventId, { signal: timeoutSignal(signal), redirect: "error" });
  const stream = await events.text();
  if (!events.ok) checkQuota(stream, events.status);
  const result = parseGradioSse(stream);
  const first = result[0];
  let url = "";
  if (model === "pi-h3" && first && typeof first === "object" && !Array.isArray(first)) {
    url = String((first as Record<string, unknown>).video_url ?? "");
  } else if (typeof first === "object" && first !== null && !Array.isArray(first)) {
    const object = first as Record<string, unknown>;
    url = String(object.url ?? object.path ?? "");
  } else if (typeof first === "string") url = first;
  return { model, space: space.repo, media: space.media as Media, url: safeHfFileUrl(space.host, url),
    seed, info: model === "pi-h3" && first && typeof first === "object" ? String((first as Record<string, unknown>).info ?? "") : "", host: space.host };
}

export async function downloadHfOutput(url: string, host: string, outputPath: string, deps: {fetcher?: Fetcher; signal?: AbortSignal} = {}) {
  const safe = safeHfFileUrl(host, url);
  const response = await (deps.fetcher ?? fetch)(safe, { redirect: "error", signal: timeoutSignal(deps.signal, 120_000) });
  if (!response.ok) checkQuota("HF media download failed: HTTP " + response.status, response.status);
  if (Number(response.headers.get("content-length") || 0) > MAX_DOWNLOAD_BYTES) throw new HfZeroGpuError("INVALID_RESPONSE", "Download is too large.");
  if (!response.body) throw new HfZeroGpuError("INVALID_RESPONSE", "Space result has no body.");
  let length = 0;
  const chunks: Uint8Array[] = [];
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_DOWNLOAD_BYTES) throw new HfZeroGpuError("INVALID_RESPONSE", "Space result exceeds 60 MiB.");
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  const content = Buffer.concat(chunks);
  if (outputPath.endsWith(".mp4") && content.subarray(4, 8).toString() !== "ftyp") throw new HfZeroGpuError("INVALID_RESPONSE", "Space output is not an MP4.");
  if (outputPath.endsWith(".png") && !content.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw new HfZeroGpuError("INVALID_RESPONSE", "Space output is not PNG.");
  }
  if (outputPath.endsWith(".jpg") && !(content[0] === 255 && content[1] === 216)) throw new HfZeroGpuError("INVALID_RESPONSE", "Space output is not JPEG.");
  if (outputPath.endsWith(".webp") && !(content.subarray(0, 4).toString() === "RIFF" && content.subarray(8, 12).toString() === "WEBP")) throw new HfZeroGpuError("INVALID_RESPONSE", "Space output is not WebP.");
  await mkdir(resolve(outputPath, ".."), { recursive: true });
  await writeFile(outputPath, content);
  return content.length;
}

export function createHfZeroGpuRunner(kind: Media, fetcher: Fetcher = fetch): NodeRunner {
  return async ({ node, params, inputs, context }) => {
    const model = String(params.providerModelId ?? params.model ?? "");
    if (!Object.prototype.hasOwnProperty.call(HF_ZERO_GPU_SPACES, model)) throw new HfZeroGpuError("INVALID_INPUT", "Unknown ZeroGPU model.");
    const space = HF_ZERO_GPU_SPACES[model as HfZeroGpuModel];
    if (space.media !== kind) throw new HfZeroGpuError("INVALID_INPUT", "Model media mismatch.");
    const sources = (Array.isArray(params.images) ? params.images : Array.isArray(inputs.images) ? inputs.images : []) as unknown[];
    if (sources.length > 1) throw new HfZeroGpuError("INVALID_INPUT", "Only one firstFrame image is supported.");
    const reference = sources[0] as {localPath?: string; path?: string} | string | undefined;
    const referencePath = typeof reference === "string" ? reference : reference?.localPath ?? reference?.path;
    const prompt = String(params.prompt ?? inputs.prompt ?? "");
    const response = await callHfZeroGpu(model as HfZeroGpuModel, prompt, params,
      { fetcher, signal: context.signal, referencePath });
    const filename = node.id + "-hf-" + randomUUID() + (kind === "video" ? ".mp4" : ".webp");
    const target = join(context.outputDirectory, "assets", filename);
    const bytes = await downloadHfOutput(response.url, response.host, target, { fetcher, signal: context.signal });
    const descriptor = { path: target, localPath: target, filename, mimeType: kind === "video" ? "video/mp4" : "image/webp", sizeBytes: bytes };
    return {
      output: { [kind]: descriptor, [kind + "s"]: [descriptor], provider: HF_ZEROGPU_PROVIDER, model, estimatedCost: 0, actualCost: 0 },
      provenance: { provider: HF_ZEROGPU_PROVIDER, model, seed: response.seed, space: response.space, quotaScope: "Hugging Face account shared ZeroGPU", authenticated: false },
      providerUsage: { provider: HF_ZEROGPU_PROVIDER, model, nodeId: node.id, nodeType: node.type, status: "succeeded", estimatedCost: 0, actualCost: 0, pricingHint: "Hugging Face anonymous ZeroGPU no money / shared quota" }
    };
  };
}
