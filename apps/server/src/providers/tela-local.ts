import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { join, resolve, relative, isAbsolute, extname } from "node:path";
import { randomUUID } from "node:crypto";
import type { NodeRunner } from "@snarkroute/executor";
import { normalizeProviderModelToV1Input } from "@snarkroute/model-catalog/dist/v1/index.js";
import { callSnarkBridge, connectSnarkBridge } from "../buzha/tools";
import { currentOpsContext } from "../agent-ops/context";
import { registerLocalCommandRuntime, registerLocalRuntimeController } from "../services/local-runtime-registry";

export const TELA_PROVIDER = "tela_local";
export const TELA_MODEL = "minimax-h3-fl2va-int4";
const root = "Y:/Приложения/Tela";
const anymove = "Y:/Приложения/AnyMove";
const models = "I:/AI/models/Tela";
const cache = "I:/AI/tela_cache";
const requiredEnv = ["TELA_MODELS", "TELA_CACHE", "COMFYUI_MODELS"];
const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
type Bridge = Awaited<ReturnType<typeof connectSnarkBridge>>;
type Status = { available: boolean; executable?: string; version?: string; reason?: string };
let statusCache: { at: number; value: Status } | undefined;
let probe: Promise<Status> | undefined;
let running = 0;
let registered = false;

function inside(base: string, file: string) {
  const r = relative(base, file);
  return r !== "" && !r.startsWith("..") && !isAbsolute(r);
}

export function usableTelaProfile(d: any): boolean {
  const p = d?.configured_resources;
  return d?.decision?.allowed === true && p?.ascii_media_staging === "tela_fl2va" &&
    (p.configured_job_limit_bytes === null || Number(p.configured_job_limit_bytes) >= 24 * 1024 ** 3) &&
    requiredEnv.every(name => p.owner_allowed_environment?.includes(name));
}

async function waitProcess(client: Bridge, id: string, signal?: AbortSignal, timeoutMs = 3600000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted || Date.now() > deadline) {
      await callSnarkBridge(client, "process_stop", { process_id: id });
      throw new Error(signal?.aborted ? "Tela cancelled" : "Tela timed out");
    }
    const s = await callSnarkBridge(client, "process_status", { process_id: id });
    if (["succeeded", "failed", "cancelled", "timed_out", "unknown"].includes(s.status)) {
      const log = await callSnarkBridge(client, "process_output", { process_id: id, max_chars: 12000 });
      if (s.status !== "succeeded" || s.exit_code !== 0) throw new Error("Tela: " + String(log.stderr || log.stdout || s.error || s.status).slice(-5000));
      return log;
    }
    await delay(1500);
  }
}

async function discoverTela(): Promise<Status> {
  let client: Bridge | undefined;
  try {
    const versions = (await readdir(root, { withFileTypes: true })).filter(x => x.isDirectory() && /^v\d+\.\d+\.\d+-cu\d+$/.test(x.name))
      .map(x => x.name).sort((a,b) => b.localeCompare(a, undefined, { numeric: true }));
    client = await connectSnarkBridge("SnarkRoute-Tela");
    const rejected: string[] = [];
    for (const version of versions) {
      const executable = join(root, version, "bin", "tela.exe");
      if (!existsSync(executable)) continue;
      const diagnostic = await callSnarkBridge(client, "bridge_diagnostics", { executable, cwd_root: "y_apps", cwd: "AnyMove" });
      if (!usableTelaProfile(diagnostic)) { rejected.push(version + ": нужен разрешённый AI-профиль и ASCII staging"); continue; }
      const p = await callSnarkBridge(client, "process_start", { executable, args: ["doctor", "--models", models], cwd_root: "y_apps", cwd: "AnyMove", timeout_seconds: 25, idempotency_key: "tela-doctor-" + randomUUID() });
      if (!p.id) throw new Error("SnarkBridge не подтвердил запуск doctor");
      const log = await waitProcess(client, p.id, undefined, 30000);
      if (!String(log.stdout).includes(TELA_MODEL + ".safetensors") || !String(log.stdout).includes("supported")) {
        rejected.push(version + ": doctor не подтвердил FL2VA и GPU"); continue;
      }
      return { available: true, executable, version };
    }
    return { available: false, reason: rejected.join("; ") || "Tela не установлена" };
  } catch (e) { return { available: false, reason: e instanceof Error ? e.message : String(e) }; }
  finally { await client?.close().catch(() => undefined); }
}

export function registerTelaRuntime() {
  if (registered) return;
  registered = true;
  registerLocalCommandRuntime({ id: "tela", label: "Tela FL2VA", demand: "heavy", recommendedFreeVramMiB: 12288, recommendedRamMiB: 8192 });
  registerLocalRuntimeController("tela", { status: async () => {
    const s = await telaStatus();
    return { online: s.available, state: !s.available ? "error" : running ? "busy" : "ready", busy: running > 0, resourceClaim: running ? "active" : "none", detail: s.reason ?? s.version };
  } });
}

export async function telaStatus(): Promise<Status> {
  registerTelaRuntime();
  if (statusCache && Date.now() - statusCache.at < 60000) return statusCache.value;
  probe ??= discoverTela().then(value => { statusCache = { at: Date.now(), value }; return value; }).finally(() => { probe = undefined; });
  return probe;
}

export async function telaModelsForCatalogV1() {
  const s = await telaStatus();
  return [normalizeProviderModelToV1Input({
    provider: TELA_PROVIDER, providerModelId: TELA_MODEL, displayName: "Tela · MiniMax H3 FL2VA INT4 (local)",
    inputTypes: ["text", "image"], outputTypes: ["video"], capabilities: ["video.generate"], roles: ["generator"],
    availability: { status: s.available ? "available" : "unavailable", source: "live", configured: s.available, reason: s.reason },
    metadata: { local: true, family: "h3", version: s.version, resourceDemand: "heavy", maximumImageInputs: 1, providerEndpoint: "snarkbridge.process_start", anymoveOnly: true }
  })];
}

export function telaRenderArgs(input: { reference: string; promptFile: string; preset: string; output: string; steps: number; seed: number }) {
  return ["render", "--preset", input.preset, "--first-frame", input.reference, "--prompt", "@" + input.promptFile,
    "--width", "1344", "--height", "768", "--frames", "124", "--steps", String(input.steps), "--seed", String(input.seed),
    "--audio", "none", "--vram-budget", "10gb", "--preview", "off", "-o", input.output];
}

export function createTelaVideoRunner(): NodeRunner {
  return async ({ node, params, inputs, context }) => {
    if (String(params.providerModelId ?? params.model) !== TELA_MODEL) throw new Error("Unsupported Tela model");
    const prompt = String(params.prompt ?? "").trim();
    if (!prompt || prompt.length > 8000) throw new Error("Invalid Tela prompt");
    const refs = params.images ?? inputs.images ?? params.image ?? inputs.image;
    const items = Array.isArray(refs) ? refs : refs ? [refs] : [];
    if (items.length !== 1) throw new Error("Tela FL2VA requires one reference image");
    const raw = typeof items[0] === "string" ? items[0] : (items[0] as Record<string, unknown>)?.localPath ?? (items[0] as Record<string, unknown>)?.path;
    if (typeof raw !== "string") throw new Error("Invalid reference path");
    const base = await realpath(anymove);
    const reference = await realpath(raw);
    if (!inside(base, reference) || ![".png", ".jpg", ".jpeg"].includes(extname(reference).toLowerCase())) throw new Error("Tela pilot: reference must be an image in AnyMove");
    const { agentOpsInstance, withLocalRuntimeLease } = await import("../agent-ops");
    const ops = await agentOpsInstance();
    if (!ops) throw new Error("Resource dispatcher is unavailable");
    const ctx = currentOpsContext();
    if (ctx.origin === "agent") {
      const p = ops.registry.policyForAgent(ctx.agentId);
      const { workspaceAllowed } = await import("../agent-ops/agents");
      if (!p.canUseHeavyGpu || !workspaceAllowed(reference, p.workspaceRoots)) throw new Error("Agent policy denies Tela GPU or reference path");
    }
    const s = await telaStatus();
    if (!s.available || !s.executable) throw new Error(s.reason ?? "Tela unavailable");
    const executable = s.executable;
    const steps = Math.max(8, Math.min(30, Math.round(Number(params.inferenceSteps) || 12)));
    const seed = Number.isSafeInteger(params.seed) ? Number(params.seed) : -1;
    return withLocalRuntimeLease("tela", TELA_MODEL, async () => {
      running++;
      const job = "video-" + randomUUID();
      const dir = join(anymove, "workspace", job);
      let client: Bridge | undefined;
      let id: string | undefined;
      let ended = false;
      try {
        await mkdir(dir, { recursive: true });
        const promptFile = join(dir, "prompt.txt"), preset = join(dir, "fl2va.txt"), output = join(dir, "generated.mp4");
        await writeFile(promptFile, prompt, "utf8");
        await writeFile(preset, "checkpoint=" + TELA_MODEL + ".safetensors\nlora=none\n", "utf8");
        client = await connectSnarkBridge("SnarkRoute-Tela");
        const diagnostic = await callSnarkBridge(client, "bridge_diagnostics", { executable, cwd_root: "y_apps", cwd: "AnyMove" });
        if (!usableTelaProfile(diagnostic)) throw new Error("Tela launch profile changed; generation refused");
        if (context.signal?.aborted) throw new Error("Tela cancelled");
        const proc = await callSnarkBridge(client, "process_start", {
          executable, args: telaRenderArgs({ reference, promptFile, preset, output, steps, seed }), cwd_root: "y_apps", cwd: "AnyMove",
          env: { TELA_MODELS: models, TELA_CACHE: cache, COMFYUI_MODELS: "off" }, timeout_seconds: 3600, idempotency_key: job
        });
        if (typeof proc.id !== "string") throw new Error("Bridge did not confirm Tela start");
        id = proc.id;
        await context.reportProgress?.(0.2, "Tela · генерация двухракурсного видео");
        await waitProcess(client, id!, context.signal);
        ended = true;
        if (context.signal?.aborted) throw new Error("Tela cancelled");
        const size = (await stat(output)).size;
        if (size < 1024) throw new Error("Tela output is missing or too small");
        await mkdir(context.outputDirectory, { recursive: true });
        const filename = job + ".mp4", target = join(context.outputDirectory, filename);
        await copyFile(output, target);
        const video = { path: target, localPath: target, filename, mimeType: "video/mp4", sizeBytes: size };
        return { output: { video, videos: [video], provider: TELA_PROVIDER, model: TELA_MODEL, estimatedCost: 0, actualCost: 0 },
          provenance: { provider: TELA_PROVIDER, model: TELA_MODEL, version: s.version, bridgeProcessId: id, sourceVideo: output, seed, steps },
          providerUsage: { provider: TELA_PROVIDER, model: TELA_MODEL, nodeId: node.id, nodeType: node.type, status: "succeeded", estimatedCost: 0, actualCost: 0, pricingHint: "local-inference-zero-api-cost" } };
      } finally {
        if (id && client && !ended) await callSnarkBridge(client, "process_stop", { process_id: id }).catch(() => undefined);
        await client?.close().catch(() => undefined);
        running--;
      }
    });
  };
}
