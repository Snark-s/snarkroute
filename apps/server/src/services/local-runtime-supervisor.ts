import { execFile } from "node:child_process";
import { createConnection } from "node:net";
import { freemem, totalmem } from "node:os";
import { promisify } from "node:util";
import { bonsaiLogPath, bonsaiRuntimeConfig, readBonsaiStatus, startBonsai, stopBonsai } from "./bonsai-local";
import { inspectH3Connection } from "./h3-connection";
import { h3LocalLogPath, h3LocalWslStatus, startH3LocalWsl, stopH3LocalWsl } from "./h3-local-wsl";
import { localUpscaleLogPath, localUpscaleRuntimeConfig, readLocalUpscaleStatus, startLocalUpscale, stopLocalUpscale } from "./local-upscale-local";
import { flux3WorkerConfig, flux3WorkerLogPath, readFlux3WorkerStatus, startFlux3Worker, stopFlux3Worker } from "./flux3-native-local";
import { qwenEditConfig, qwenEditLogPath, readQwenEditStatus, startQwenEdit, stopQwenEdit } from "./qwen-edit-local";
import { readStableDiffusionStatus, stableDiffusionConfig, stableDiffusionLogPath, startStableDiffusion, stopStableDiffusion } from "./stable-diffusion-local";
import { ollamaLogSources, readOllamaStatus, startOllama, stopOllama } from "./ollama-local";
import { readYue2Status, startYue2, stopYue2, yue2Config, yue2LogSources } from "./yue2-local";
import { readSnarkBridgeStatus, snarkBridgeConfig, snarkBridgeLogSources, startSnarkBridge, stopSnarkBridge, type SnarkBridgeStatus } from "./snarkbridge-local";
import { registerServiceLogProvider } from "./service-logs";
import { createStatusProbe } from "./status-probe-cache";
import { writeEnvValue } from "./env";
import { localOpenAiConfigs } from "../providers/local-openai";
import { QWEN4_MODEL_ID, QWEN4_RUNTIME_ID, qwen4Enabled, qwen4Config, qwen4InferenceVerified, qwen4MemoryProfile, qwen4ResourceProfileRevision, readQwen4Status, startQwen4, stopQwen4 } from "./qwen4-local";
import { localServiceUrl } from "./local-service-endpoints";
import { registerAutonomousApps } from "./autonomous-apps";
import {
  getRegisteredLocalRuntime,
  isRegisteredLocalRuntime,
  listRegisteredLocalRuntimes,
  localRuntimeController,
  startableLocalRuntimeForModel,
  type LocalRuntimeController,
  registerLocalRuntimeController,
  registerLocalRuntimeEndpoint,
  type RegisteredLocalRuntime,
  type RegisteredRuntimeDemand
} from "./local-runtime-registry";

const execFileAsync = promisify(execFile);
const builtinRuntimeIds = new Set(["bonsai", "ollama", "h3", "yue2", "upscale", "snarkbridge"]);
let pendingStart: Promise<unknown> = Promise.resolve();
let lastSnapshot: { at: number; observation: number; snapshot: LocalRuntimeSnapshot } | undefined;
let observationSequence = 0;
let snapshotGeneration = 0;
const displaySnapshot = createStatusProbe(() => collectLocalRuntimeSnapshot(true), 0);
const bridgeStatus = createStatusProbe(readSnarkBridgeStatus, value => value.status === "starting" || value.status === "stopping" ? 1_500 : 5_000);
const gpuStatus = createStatusProbe(readGpuTelemetry, 2_000);

/** Shared observational reads for UI and catalog. Admission always takes a fresh snapshot. */
export const readSnarkBridgeDisplayStatus = bridgeStatus.read;
export const readGpuDisplayTelemetry = gpuStatus.read;

export function readLocalRuntimeStatusSnapshot(): Promise<LocalRuntimeSnapshot> {
  const updating = lastSnapshot?.snapshot.runtimes.some(runtime => runtime.busy || runtime.state === "starting" || runtime.state === "loading");
  const recent = recentLocalRuntimeSnapshot(updating ? 1_500 : 5_000);
  return recent ? Promise.resolve(recent) : displaySnapshot.read();
}

export function invalidateLocalRuntimeStatus(): void {
  snapshotGeneration += 1;
  lastSnapshot = undefined;
  displaySnapshot.invalidate();
  bridgeStatus.invalidate();
  gpuStatus.invalidate();
}

export type LocalRuntimeId = string;
export type RuntimeDemand = RegisteredRuntimeDemand;
export type RuntimeClaim = "none" | "resident" | "active" | "unknown";
export type RuntimeState = "stopped" | "starting" | "loading" | "ready" | "busy" | "error";
export type AdmissionIntent = "workload" | "start";

export type LocalRuntimeStatus = {
  id: LocalRuntimeId;
  label: string;
  state: RuntimeState;
  online: boolean;
  busy: boolean;
  resourceClaim: RuntimeClaim;
  residentModelIds?: string[];
  residentVramMiB?: Record<string, number>;
  residentRamMiB?: Record<string, number>;
  demand: RuntimeDemand;
  claimsOnStart: boolean;
  control: { canStart: boolean; canStop: boolean };
  activeJobs?: number;
  detail?: string;
  endpoint?: string;
  discovered?: boolean;
};

export type LocalRuntimeSnapshot = {
  capturedAt: string;
  gpu?: {
    name: string;
    totalMiB: number;
    usedMiB: number;
    freeMiB: number;
    utilizationPercent: number;
  };
  memory: { totalMiB: number; usedMiB: number; freeMiB: number };
  runtimes: LocalRuntimeStatus[];
  pressure: { level: "idle" | "busy" | "critical"; summary: string };
};

export type LocalRuntimeAdmission = {
  residentVramMiB?: number;
  residentRamMiB?: number;
  target: LocalRuntimeId;
  intent: AdmissionIntent;
  allowed: boolean;
  requiresConfirmation: boolean;
  blockers: string[];
  warnings: string[];
  conflictingRuntimeIds: LocalRuntimeId[];
  summary: string;
};

export class LocalRuntimeAdmissionError extends Error {
  readonly code = "LOCAL_RUNTIME_ADMISSION";
  readonly retryable = true;
  readonly details: Record<string, unknown>;
  constructor(readonly decision: LocalRuntimeAdmission) {
    super(decision.summary);
    this.name = "LocalRuntimeAdmissionError";
    this.details = { origin: "snarkroute", runtime: decision.target, requiresConfirmation: decision.requiresConfirmation };
  }
}

export function readLocalRuntimeSnapshot(): Promise<LocalRuntimeSnapshot> {
  return collectLocalRuntimeSnapshot(false);
}

async function collectLocalRuntimeSnapshot(display: boolean): Promise<LocalRuntimeSnapshot> {
  const generation = snapshotGeneration;
  const observation = ++observationSequence;
  ensureRuntimeRegistrations();
  const [bonsai, ollama, h3, yue2, upscale, bridge, gpu] = await Promise.all([
    readBonsaiStatus(),
    readOllamaStatus(),
    inspectH3Connection(),
    readYue2Status(),
    readLocalUpscaleStatus(),
    (display ? readSnarkBridgeDisplayStatus() : readSnarkBridgeStatus()).catch(() => undefined),
    display ? readGpuDisplayTelemetry() : readGpuTelemetry()
  ]);
  const h3Local = h3LocalWslStatus(h3);
  const memory = memoryTelemetry();
  const builtins: LocalRuntimeStatus[] = [
    {
      ...runtimeBase("bonsai"),
      state: bonsai.status === "ready" ? "ready" : bonsai.status,
      online: bonsai.status !== "stopped" && bonsai.status !== "error",
      busy: false,
      resourceClaim: ["starting", "loading", "ready"].includes(bonsai.status) ? "resident" : "none",
      residentModelIds: bonsai.status === "ready" && bonsai.model_id ? [bonsai.model_id] : [],
      control: {
        canStart: bonsai.status === "stopped",
        canStop: ["starting", "loading", "ready"].includes(bonsai.status)
      },
      ...(bonsai.error ? { detail: bonsai.error } : {})
    },
    {
      ...runtimeBase("ollama"),
      state: ollama.status,
      online: ollama.online,
      busy: false,
      resourceClaim: ollama.residentModels.length ? "resident" : "none",
      residentModelIds: ollama.residentModels,
      residentVramMiB: ollama.residentVramMiB,
      control: {
        canStart: ollama.status === "stopped",
        canStop: ollama.online && (ollama.residentModels.length > 0 || ollama.status === "starting")
      },
      ...(ollama.residentModels.length ? { detail: `В памяти: ${ollama.residentModels.join(", ")}` } : ollama.error ? { detail: ollama.error } : {})
    },
    {
      ...runtimeBase("h3"),
      state: h3.ready ? (Number(h3.activeJobs ?? 0) > 0 ? "busy" : "ready") : "stopped",
      online: h3.ready,
      busy: Number(h3.activeJobs ?? 0) > 0,
      resourceClaim: Number(h3.activeJobs ?? 0) > 0 ? "active" : "none",
      activeJobs: Number(h3.activeJobs ?? 0),
      control: {
        canStart: !h3.ready && h3Local.supported,
        canStop: Boolean(h3Local.running)
      },
      ...(h3.ready ? { detail: h3.backend ? `${h3.backend}${h3.backendVersion ? ` · ${h3.backendVersion}` : ""}` : undefined } : h3.error ? { detail: h3.error } : {})
    },
    {
      ...runtimeBase("yue2"),
      state: yue2.status === "generating" ? "busy" : yue2.status === "error" ? "error" : yue2.status,
      online: yue2.status !== "stopped" && yue2.status !== "error",
      busy: yue2.generating,
      resourceClaim: yue2.generating ? "active" : yue2.model_loaded || yue2.status === "loading" ? "resident" : "none",
      control: {
        canStart: yue2.status === "stopped",
        canStop: yue2.status !== "stopped" && yue2.status !== "error"
      },
      ...(yue2.error ? { detail: yue2.error } : {})
    },
    {
      ...runtimeBase("upscale"),
      state: upscale.state,
      online: upscale.online,
      busy: upscale.activeJobs > 0,
      resourceClaim: upscale.activeJobs > 0 ? "active" : "none",
      activeJobs: upscale.activeJobs,
      control: {
        canStart: upscale.state === "stopped" && upscale.configured,
        canStop: upscale.online
      },
      ...(upscale.error ? { detail: upscale.error } : {})
    },
    ...(bridge ? [snarkBridgeRuntime(bridge)] : [])
  ];

  const dynamicDefinitions = listRegisteredLocalRuntimes().filter(runtime => !builtinRuntimeIds.has(runtime.id));
  const dynamic = await Promise.all(dynamicDefinitions.map(readDiscoveredRuntimeStatus));
  const runtimes = [...builtins, ...dynamic];
  const snapshot: LocalRuntimeSnapshot = {
    capturedAt: new Date().toISOString(),
    ...(gpu ? { gpu } : {}),
    memory,
    runtimes,
    pressure: pressure(runtimes, gpu, memory)
  };
  if (generation === snapshotGeneration && (!lastSnapshot || lastSnapshot.observation < observation)) {
    lastSnapshot = { at: Date.now(), observation, snapshot };
  }
  return snapshot;
}

/** The snapshot the runtime deck polled most recently, if it is fresh enough (avoids a second probe). */
export function recentLocalRuntimeSnapshot(maxAgeMs: number): LocalRuntimeSnapshot | undefined {
  return lastSnapshot && Date.now() - lastSnapshot.at <= maxAgeMs ? lastSnapshot.snapshot : undefined;
}

export function planLocalRuntimeAdmission(
  target: LocalRuntimeId,
  snapshot: LocalRuntimeSnapshot,
  intent: AdmissionIntent = "workload",
  requestedModelId?: string
): LocalRuntimeAdmission {
  const status = snapshot.runtimes.find(runtime => runtime.id === target);
  const registered = getRegisteredLocalRuntime(target);
  const profile = {
    label: status?.label ?? registered?.label ?? target,
    demand: status?.demand ?? registered?.demand ?? "unknown" as RuntimeDemand,
    claimsOnStart: status?.claimsOnStart ?? registered?.claimsOnStart ?? false,
    recommendedFreeVramMiB: registered?.recommendedFreeVramMiB
  };
  const effectiveDemand: RuntimeDemand = intent === "start" && !profile.claimsOnStart ? "none" : profile.demand;
  // A workload on a runtime that already holds its model allocates no new weights: the VRAM it
  // occupies is its own and must not count as GPU pressure against itself.
  const targetHoldsItsModel = intent === "workload" && status?.online === true
    && (status.resourceClaim === "resident" || status.resourceClaim === "active");
  const reusesResidentTextModel = targetHoldsItsModel && (target === "bonsai" || target === "ollama" || target === "yue2_studio" || target === QWEN4_RUNTIME_ID)
    && Boolean(requestedModelId && status?.residentModelIds?.includes(requestedModelId));
  const blockers: string[] = [];
  const warnings: string[] = [];
  const conflicts = new Set<LocalRuntimeId>();

  if (effectiveDemand !== "none" && effectiveDemand !== "light") {
    if (!snapshot.gpu) blockers.push(`${profile.label}: GPU telemetry is unavailable; resource admission cannot be verified.`);
    if (effectiveDemand === "unknown") {
      warnings.push(`${profile.label}: требования к GPU/VRAM не описаны. SnarkRoute будет ориентироваться только на текущую загрузку и известные конфликты.`);
    }

    for (const runtime of snapshot.runtimes) {
      if (runtime.id === target || runtime.resourceClaim === "none") continue;
      if (effectiveDemand === "exclusive") {
        conflicts.add(runtime.id);
        blockers.push(`${runtime.label} уже держит GPU-ресурсы (${claimLabel(runtime.resourceClaim)}). Перед локальной задачей ${profile.label} его лучше остановить.`);
        continue;
      }
      if (runtime.demand === "exclusive" && runtime.resourceClaim === "active") {
        conflicts.add(runtime.id);
        blockers.push(`${runtime.label} сейчас активно использует GPU. ${profile.label} нельзя безопасно запускать параллельно.`);
        continue;
      }
      if (runtime.resourceClaim === "unknown") {
        conflicts.add(runtime.id);
        warnings.push(`${runtime.label} запущен, но SnarkRoute пока не знает его реальную GPU-нагрузку. Параллельный запуск ${profile.label} требует осторожности.`);
        continue;
      }
      if (runtime.demand === "heavy" || runtime.resourceClaim === "resident" || runtime.resourceClaim === "active") {
        conflicts.add(runtime.id);
        warnings.push(`${runtime.label} уже держит большую модель или выполняет GPU-задачу. Параллельный запуск ${profile.label} может вызвать OOM или сильные подвисания.`);
      }
    }

    if (snapshot.gpu) {
      const usedRatio = snapshot.gpu.totalMiB > 0 ? snapshot.gpu.usedMiB / snapshot.gpu.totalMiB : 0;
      if (!blockers.length && usedRatio >= 0.7 && !targetHoldsItsModel) {
        warnings.push(`GPU уже занят на ${Math.round(usedRatio * 100)}%: свободно ${formatGiB(snapshot.gpu.freeMiB)} из ${formatGiB(snapshot.gpu.totalMiB)}.`);
      }
      const credited = reusesResidentTextModel && requestedModelId ? Math.min(snapshot.gpu.usedMiB, Math.max(0,status?.residentVramMiB?.[requestedModelId] ?? 0)) : 0;
      const recommended = profile.recommendedFreeVramMiB === undefined ? undefined : credited > 0 ? Math.max(1024,profile.recommendedFreeVramMiB-credited) : profile.recommendedFreeVramMiB;
      if (recommended && snapshot.gpu.freeMiB < recommended) {
        blockers.push(`Для ${profile.label} требуется хотя бы ${formatGiB(recommended)} свободной VRAM; сейчас ${formatGiB(snapshot.gpu.freeMiB)}.`);
      }
    }

    // Reusing verified resident weights needs working headroom; preserve the 2 GiB critical floor.
    if (snapshot.memory.totalMiB > 0 && snapshot.memory.freeMiB / snapshot.memory.totalMiB < 0.12
      && (!reusesResidentTextModel || snapshot.memory.freeMiB < 2048)) {
      warnings.push(`Оперативная память почти заполнена: свободно ${formatGiB(snapshot.memory.freeMiB)} из ${formatGiB(snapshot.memory.totalMiB)}. Система может начать активно свопить.`);
    }
  }

  const allowed = blockers.length === 0;
  const requiresConfirmation = allowed && warnings.length > 0;
  const summary = blockers[0]
    ?? warnings[0]
    ?? (effectiveDemand === "none"
      ? `${profile.label}: фоновый процесс можно запустить; тяжелые ресурсы он захватит только при работе.`
      : `${profile.label}: конфликтов с известными локальными runtime нет.`);

  return {
    target,
    intent,
    ...(reusesResidentTextModel && requestedModelId && status?.residentVramMiB?.[requestedModelId] !== undefined ? { residentVramMiB: status.residentVramMiB[requestedModelId] } : {}),
    ...(reusesResidentTextModel && requestedModelId && status?.residentRamMiB?.[requestedModelId] !== undefined ? { residentRamMiB: status.residentRamMiB[requestedModelId] } : {}),
    allowed,
    requiresConfirmation,
    blockers,
    warnings,
    conflictingRuntimeIds: [...conflicts],
    summary
  };
}

export async function admissionForLocalRuntime(target: LocalRuntimeId, intent: AdmissionIntent = "workload", requestedModelId?: string) {
  const snapshot = await readLocalRuntimeSnapshot();
  if (!snapshot.runtimes.some(runtime => runtime.id === target)) throw new Error(`Unknown local runtime: ${target}`);
  return { snapshot, decision: planLocalRuntimeAdmission(target, snapshot, intent, requestedModelId) };
}

export async function assertLocalRuntimeAdmission(target: LocalRuntimeId, requestedModelId?: string): Promise<void> {
  const { decision } = await admissionForLocalRuntime(target, "workload", requestedModelId);
  if (!decision.allowed || decision.requiresConfirmation) throw new LocalRuntimeAdmissionError(decision);
}

export async function startLocalRuntime(target: LocalRuntimeId, options: { force?: boolean } = {}) {
  // Serialize admission with startup so two models cannot both admit against an idle snapshot.
  const operation = pendingStart.then(() => startLocalRuntimeAdmitted(target, options));
  pendingStart = operation.catch(() => undefined);
  return operation;
}

async function startLocalRuntimeAdmitted(target: LocalRuntimeId, options: { force?: boolean }) {
  ensureRuntimeRegistrations();
  const before = await readLocalRuntimeSnapshot();
  const decision = planLocalRuntimeAdmission(target, before, "start");
  if (!decision.allowed || decision.requiresConfirmation && !options.force) throw new LocalRuntimeAdmissionError(decision);
  const controller = localRuntimeController(target);
  if (!controller?.start) throw new Error(`${runtimeLabel(target)} обнаружен автоматически, но его адаптер не объявил безопасный способ запуска.`);
  try { await controller.start(); }
  finally { invalidateLocalRuntimeStatus(); }
  return { decision, snapshot: await readLocalRuntimeSnapshot() };
}

/** Read-only discovery: never starts a process or downloads a model. */
export function localRuntimeForOnDemandModel(endpoint: string, modelId: string) {
  ensureRuntimeRegistrations();
  return startableLocalRuntimeForModel(endpoint, modelId);
}

/** Called under the existing workload lease. The shared start serializer owns admission. */
export async function ensureRegisteredLocalModelReady(modelId: string, controller: LocalRuntimeController, admittedStart: () => Promise<unknown>) {
  if (!controller.start || !controller.status || !controller.canStartModel?.(modelId)) throw new Error(`Local model ${modelId} has no verified on-demand controller.`);
  let status = await controller.status();
  if (!status.online) {
    await admittedStart();
    status = await controller.status();
  }
  if (!status.online || !status.residentModelIds?.includes(modelId)) throw new Error(`Local runtime has not verified the requested model ${modelId}.`);
}

export async function ensureLocalModelReady(runtimeId: string, modelId: string) {
  ensureRuntimeRegistrations();
  const controller = localRuntimeController(runtimeId);
  if (!controller) throw new Error(`Unknown managed runtime ${runtimeId}`);
  await ensureRegisteredLocalModelReady(modelId, controller, () => startLocalRuntime(runtimeId));
}

export async function stopLocalRuntime(target: LocalRuntimeId) {
  ensureRuntimeRegistrations();
  const controller = localRuntimeController(target);
  if (!controller?.stop) throw new Error(`${runtimeLabel(target)} обнаружен автоматически, но его адаптер не объявил безопасный способ остановки.`);
  try { await controller.stop(); }
  finally { invalidateLocalRuntimeStatus(); }
  return { snapshot: await readLocalRuntimeSnapshot() };
}

export function isLocalRuntimeId(value: string): value is LocalRuntimeId {
  return builtinRuntimeIds.has(value) || isRegisteredLocalRuntime(value);
}

function ensureRuntimeRegistrations(): void {
  registerAutonomousApps();
  const ollamaEndpoint = localServiceUrl('ollama_inference');
  let bonsaiEndpoint = localServiceUrl('bonsai_inference', '/v1');
  try { bonsaiEndpoint = bonsaiRuntimeConfig().baseUrl; } catch {}
  // LOCAL_LLM_BASE_URL may name Ollama itself; Bonsai must not take over Ollama's runtime identity.
  if (sameLoopbackPort(bonsaiEndpoint, ollamaEndpoint)) bonsaiEndpoint = localServiceUrl('bonsai_inference', '/v1');
  registerLocalRuntimeEndpoint({ id: "bonsai", label: "Bonsai", endpoint: bonsaiEndpoint, demand: "heavy", claimsOnStart: true, source: "builtin" });
  registerLocalRuntimeController("bonsai", { start: startBonsai, stop: stopBonsai });
  registerBuiltinLogs();

  registerLocalRuntimeEndpoint({ id: "ollama", label: "Ollama", endpoint: ollamaEndpoint, demand: "heavy", claimsOnStart: false, source: "builtin" });
  registerLocalRuntimeController("ollama", { start: startOllama, stop: stopOllama });

  const h3Endpoint = process.env.H3_WORKER_URL?.trim() || localServiceUrl('h3_worker');
  registerLocalRuntimeEndpoint({ id: "h3", label: "H3", endpoint: h3Endpoint, demand: "exclusive", claimsOnStart: true, source: "builtin" });
  registerLocalRuntimeController("h3", {
    start: async () => {
      const started = await startH3LocalWsl();
      await writeEnvValue("H3_WORKER_URL", started.status.workerUrl);
      await writeEnvValue("H3_WORKER_SERVICE_TOKEN", started.serviceToken);
      process.env.H3_WORKER_URL = started.status.workerUrl;
      process.env.H3_WORKER_SERVICE_TOKEN = started.serviceToken;
    },
    stop: stopH3LocalWsl
  });

  registerLocalRuntimeEndpoint({ id: "yue2", label: "YuE2", endpoint: yue2Config.url, demand: "heavy", claimsOnStart: true, source: "builtin" });
  registerLocalRuntimeController("yue2", { start: startYue2, stop: stopYue2 });

  try {
    const upscale = localUpscaleRuntimeConfig();
    registerLocalRuntimeEndpoint({ id: "upscale", label: "Upscale", endpoint: upscale.baseUrl, demand: "heavy", claimsOnStart: false, recommendedFreeVramMiB: 8192, source: "builtin" });
    registerLocalRuntimeController("upscale", { start: startLocalUpscale, stop: stopLocalUpscale });
  } catch {}

  try {
    const sd = stableDiffusionConfig();
    registerLocalRuntimeEndpoint({ id: "stable_diffusion", label: "Stable Diffusion WebUI", endpoint: sd.baseUrl, provider: "stable_diffusion", demand: "heavy", claimsOnStart: true, recommendedFreeVramMiB: 6144, recommendedRamMiB: 2048, source: "builtin" });
    registerLocalRuntimeController("stable_diffusion", {
      start: startStableDiffusion, stop: stopStableDiffusion,
      status: async () => { const s = await readStableDiffusionStatus(); return { online: s.online, state: s.state, resourceClaim: s.online ? "resident" : s.state === "starting" ? "active" : "none", ...(s.error ? { detail: s.error } : {}) }; }
    });
    registerServiceLogProvider({ id: "stable_diffusion", label: "Stable Diffusion WebUI", sources: () => [{ id: "runtime", title: "AUTOMATIC1111", path: stableDiffusionLogPath(), owner: "managed" as const }] });
  } catch {}

  // FLUX.3 Klein persistent worker: loads lazily, unloads VRAM when idle.
  try {
    const flux3 = flux3WorkerConfig();
    registerLocalRuntimeEndpoint({ id: "flux3", label: "FLUX.3 Klein", endpoint: flux3.baseUrl, provider: "flux3_native", demand: "heavy", claimsOnStart: false, recommendedFreeVramMiB: 10240, source: "builtin", modelIds: ["flux-3-image-klein"] });
    registerLocalRuntimeController("flux3", {
      start: startFlux3Worker,
      stop: stopFlux3Worker,
      status: async () => {
        const s = await readFlux3WorkerStatus();
        return { online: s.online, state: s.state, busy: s.activeJobs > 0, ...(s.error ? { detail: s.error } : {}) };
      }
    });
    registerServiceLogProvider({ id: "flux3", label: "FLUX.3 Klein", sources: () => [{ id: "runtime", title: "worker", path: flux3WorkerLogPath(), owner: "managed" as const }] });
  } catch {}

  // Qwen-Image-Edit-2511 on sd.cpp sd-server: heavy, stopped by its own idle watch.
  try {
    const qwen = qwenEditConfig();
    registerLocalRuntimeEndpoint({ id: "qwen_edit", label: "Qwen-Image-Edit", endpoint: qwen.baseUrl, provider: "qwen_edit_local", demand: "heavy", claimsOnStart: true, recommendedFreeVramMiB: 10240, source: "builtin", modelIds: ["qwen-image-edit-2511"] });
    registerLocalRuntimeController("qwen_edit", {
      start: startQwenEdit,
      stop: stopQwenEdit,
      status: async () => {
        const s = await readQwenEditStatus();
        return { online: s.online, state: s.state, busy: s.activeJobs > 0, ...(s.error ? { detail: s.error } : {}) };
      }
    });
    registerServiceLogProvider({ id: "qwen_edit", label: "Qwen-Image-Edit", sources: () => [{ id: "runtime", title: "sd-server", path: qwenEditLogPath(), owner: "managed" as const }] });
  } catch {}

  // SnarkBridge (ChatGPT MCP + tunnel) holds no GPU; it is listed so the Мастерская controls it like the others.
  try {
    const bridge = snarkBridgeConfig();
    registerLocalRuntimeEndpoint({ id: "snarkbridge", label: "SnarkBridge", endpoint: `http://127.0.0.1:${bridge.mcpPort}`, demand: "none", claimsOnStart: false, source: "builtin" });
    registerLocalRuntimeController("snarkbridge", { start: startSnarkBridge, stop: stopSnarkBridge });
  } catch {}

  if (qwen4Enabled()) {
    const qwen4 = qwen4Config();
    registerLocalRuntimeEndpoint({ id: QWEN4_RUNTIME_ID, label: "Qwen4 35B (experimental)", endpoint: qwen4.endpoint, provider: "local_openai", demand: "heavy", claimsOnStart: true, recommendedFreeVramMiB: qwen4MemoryProfile().vramMiB, recommendedRamMiB: qwen4MemoryProfile().ramMiB, guardedRamBudget: true, resourceProfileRevision: qwen4ResourceProfileRevision(), source: "builtin", modelIds: [QWEN4_MODEL_ID] });
    registerLocalRuntimeController(QWEN4_RUNTIME_ID, { start: startQwen4, stop: stopQwen4, status: readQwen4Status, canStartModel: id => id === QWEN4_MODEL_ID && qwen4Enabled() && qwen4InferenceVerified() });
    registerServiceLogProvider({ id: QWEN4_RUNTIME_ID, label: "Qwen4", sources: () => [{ id: "runtime", title: "llama-server", path: qwen4.logPath, owner: "managed" as const }] });
  }

  for (const config of safeLocalOpenAiConfigs()) {
    registerLocalRuntimeEndpoint({
      endpoint: config.baseUrl,
      provider: "local_openai",
      demand: "unknown",
      claimsOnStart: false,
      source: "provider-metadata",
      modelIds: config.modelIds ?? [config.fallbackModelId]
    });
  }
}

/** Where the Мастерская terminals find each built-in runtime's console output. */
function registerBuiltinLogs(): void {
  const managed = (title: string, path: string) => [{ id: "runtime", title, path, owner: "managed" as const }];
  registerServiceLogProvider({ id: "bonsai", label: "Bonsai", sources: () => managed("llama-server", bonsaiLogPath()) });
  registerServiceLogProvider({ id: "ollama", label: "Ollama", sources: () => ollamaLogSources() });
  registerServiceLogProvider({ id: "h3", label: "H3", sources: () => managed("WSL: воркер и SGLang", h3LocalLogPath()) });
  registerServiceLogProvider({ id: "yue2", label: "YuE2", sources: context => yue2LogSources(context) });
  registerServiceLogProvider({ id: "upscale", label: "Upscale", sources: () => managed("uvicorn", localUpscaleLogPath()) });
  registerServiceLogProvider({ id: "snarkbridge", label: "SnarkBridge", sources: () => snarkBridgeLogSources() });
}

function sameLoopbackPort(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    return left.protocol === right.protocol && left.port === right.port;
  } catch {
    return false;
  }
}

function safeLocalOpenAiConfigs() {
  try { return localOpenAiConfigs(); }
  catch { return []; }
}

function snarkBridgeRuntime(bridge: SnarkBridgeStatus): LocalRuntimeStatus {
  return {
    ...runtimeBase("snarkbridge"),
    // "MCP running / tunnel disconnected" is an error for the runtime deck; the card shows the detail.
    state: bridge.status === "running" ? "ready" : bridge.status === "stopped" ? "stopped" : bridge.status === "starting" ? "starting" : bridge.status === "stopping" ? "busy" : "error",
    online: bridge.running,
    busy: bridge.status === "stopping",
    resourceClaim: "none",
    control: { canStart: bridge.control.canStart, canStop: bridge.control.canStop },
    detail: bridge.control.blockedReason ? `${bridge.summary} · ${bridge.control.blockedReason}` : bridge.summary
  };
}

function runtimeBase(id: string) {
  const runtime = getRegisteredLocalRuntime(id);
  return {
    id,
    label: runtime?.label ?? id,
    demand: runtime?.demand ?? "unknown" as RuntimeDemand,
    claimsOnStart: runtime?.claimsOnStart ?? false,
    ...(runtime?.endpoint ? { endpoint: runtime.endpoint } : {})
  };
}

async function readDiscoveredRuntimeStatus(runtime: RegisteredLocalRuntime): Promise<LocalRuntimeStatus> {
  const controller = localRuntimeController(runtime.id);
  if (controller?.status) {
    const reported = await controller.status();
    return {
      id: runtime.id,
      label: runtime.label,
      state: reported.state,
      online: reported.online,
      busy: reported.busy ?? false,
      resourceClaim: reported.resourceClaim ?? "none",
      residentModelIds: reported.residentModelIds,
      residentVramMiB: reported.residentVramMiB,
      residentRamMiB: reported.residentRamMiB,
      demand: runtime.demand,
      claimsOnStart: runtime.claimsOnStart,
      control: { canStart: !reported.online && reported.state !== "error" && Boolean(controller.start), canStop: reported.online && Boolean(controller.stop) },
      endpoint: runtime.endpoint,
      ...(reported.detail ? { detail: reported.detail } : {})
    };
  }
  const online = await endpointReachable(runtime.endpoint);
  const resourceClaim: RuntimeClaim = !online
    ? "none"
    : runtime.claimsOnStart
      ? "resident"
      : runtime.demand === "none" || runtime.demand === "light"
        ? "none"
        : "unknown";
  const models = runtime.modelIds.length ? ` · модели: ${runtime.modelIds.join(", ")}` : "";
  return {
    id: runtime.id,
    label: runtime.label,
    state: online ? "ready" : "stopped",
    online,
    busy: false,
    resourceClaim,
    demand: runtime.demand,
    claimsOnStart: runtime.claimsOnStart,
    control: { canStart: !online && Boolean(controller?.start), canStop: online && Boolean(controller?.stop) },
    endpoint: runtime.endpoint,
    discovered: true,
    detail: `${runtime.provider ?? "local"} · ${runtime.endpoint}${models} · нагрузка ${runtime.demand === "unknown" ? "неизвестна" : runtime.demand}`
  };
}

function endpointReachable(endpoint: string): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false;
    let url: URL;
    try { url = new URL(endpoint); }
    catch { resolve(false); return; }
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const socket = createConnection({ host: url.hostname.replace(/^\[|\]$/g, ""), port });
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(600);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export async function readGpuTelemetry(): Promise<LocalRuntimeSnapshot["gpu"] | undefined> {
  try {
    const { stdout } = await execFileAsync("nvidia-smi", [
      "--query-gpu=name,memory.total,memory.used,memory.free,utilization.gpu",
      "--format=csv,noheader,nounits"
    ], { timeout: 1500, windowsHide: true, maxBuffer: 16_384 });
    const first = stdout.trim().split(/\r?\n/)[0];
    if (!first) return undefined;
    const parts = first.split(",").map(value => value.trim());
    const [name, total, used, free, utilization] = parts;
    const values = [total, used, free, utilization].map(Number);
    if (!name || values.some(value => !Number.isFinite(value))) return undefined;
    return {
      name,
      totalMiB: Math.round(values[0]),
      usedMiB: Math.round(values[1]),
      freeMiB: Math.round(values[2]),
      utilizationPercent: Math.round(values[3])
    };
  } catch {
    return undefined;
  }
}

function memoryTelemetry(): LocalRuntimeSnapshot["memory"] {
  const total = Math.round(totalmem() / 1024 ** 2);
  const free = Math.round(freemem() / 1024 ** 2);
  return { totalMiB: total, usedMiB: Math.max(0, total - free), freeMiB: free };
}

function pressure(
  runtimes: LocalRuntimeStatus[],
  gpu: LocalRuntimeSnapshot["gpu"] | undefined,
  memory: LocalRuntimeSnapshot["memory"]
): LocalRuntimeSnapshot["pressure"] {
  const activeExclusive = runtimes.some(runtime => runtime.demand === "exclusive" && runtime.resourceClaim === "active");
  const claims = runtimes.filter(runtime => runtime.resourceClaim !== "none");
  const lowGpu = Boolean(gpu && gpu.freeMiB < 2048);
  const lowRam = memory.freeMiB < 2048;
  const level = activeExclusive || lowGpu || lowRam ? "critical" : claims.length || Boolean(gpu && gpu.usedMiB / Math.max(1, gpu.totalMiB) > 0.5) ? "busy" : "idle";
  const named = claims.map(runtime => runtime.label).join(", ");
  const gpuText = gpu ? `GPU ${formatGiB(gpu.usedMiB)} / ${formatGiB(gpu.totalMiB)}` : "GPU telemetry unavailable";
  return {
    level,
    summary: named ? `${gpuText}. Ресурсы держат или могут держать: ${named}.` : `${gpuText}. Известных тяжелых runtime сейчас нет.`
  };
}

function claimLabel(claim: RuntimeClaim): string {
  if (claim === "active") return "активная задача";
  if (claim === "resident") return "модель в памяти";
  if (claim === "unknown") return "нагрузка неизвестна";
  return "нет";
}

function runtimeLabel(id: string): string {
  return getRegisteredLocalRuntime(id)?.label ?? id;
}

function formatGiB(mib: number): string {
  return `${(mib / 1024).toFixed(mib >= 10 * 1024 ? 1 : 2)} ГБ`;
}
