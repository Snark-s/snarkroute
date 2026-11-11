import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { repoRoot } from "../server-paths";
import { localServiceUrl } from "./local-service-endpoints";
import { killProcessTree, launchBackgroundService, processAlive, PYTHON_LOG_ENV, watchProcessExit } from "./background-process";
import { normalizeStableDiffusionModels } from "./local-stable-diffusion";

export type StableDiffusionStatus = { service: "AUTOMATIC1111"; state: "stopped"|"starting"|"ready"|"busy"|"error"; online: boolean; configured: boolean; endpoint: string; modelCount: number; error?: string };
let launchStartedAt = 0;
let launchError: string | undefined;

export function stableDiffusionConfig(env: NodeJS.ProcessEnv = process.env) {
  const baseUrl = localServiceUrl("stable_diffusion").replace(/\/$/, "");
  const root = win32.normalize(env.STABLE_DIFFUSION_ROOT?.trim() || "I:/AI/stable-diffusion");
  return { enabled: env.STABLE_DIFFUSION_ENABLED === "1", baseUrl, port: Number(new URL(baseUrl).port), root,
    python: join(root, "venv", "Scripts", "python.exe"), launch: join(root, "launch.py"), dataDir: root,
    modelsDir: win32.normalize(env.STABLE_DIFFUSION_MODELS_DIR?.trim() || "I:/AI/models"),
    cacheDir: win32.normalize(env.STABLE_DIFFUSION_CACHE_DIR?.trim() || win32.join(win32.dirname(root), "cache")),
    tempDir: join(root, "tmp"), pidFile: join(repoRoot, "apps", "server", "data", "stable-diffusion.pid") };
}
export function stableDiffusionLogPath() { return join(repoRoot, "apps", "server", "data", "stable-diffusion-runtime.log"); }
export function stableDiffusionLaunchArgs(config = stableDiffusionConfig()) { return ["launch.py", "--skip-prepare-environment", "--api", "--port", String(config.port), "--no-download-sd-model", "--opt-sdp-attention", "--no-half-vae", "--data-dir", config.dataDir, "--models-dir", config.modelsDir]; }

/** WebUI publishes routes before initializing default extension arguments. */
export function stableDiffusionStartupComplete(log: string): boolean {
  const launch = log.lastIndexOf("▶ AUTOMATIC1111:");
  return launch >= 0 && /\bStartup time:/.test(log.slice(launch));
}

export async function readStableDiffusionStatus(fetchImpl: typeof fetch = fetch, env: NodeJS.ProcessEnv = process.env): Promise<StableDiffusionStatus> {
  const config = stableDiffusionConfig(env); const configured = config.enabled && existsSync(config.python) && existsSync(config.launch);
  const pid = readPid(config.pidFile);
  if (pid && processAlive(pid)) {
    let initialized = false;
    try { initialized = stableDiffusionStartupComplete(readFileSync(stableDiffusionLogPath(), "utf8")); } catch {}
    if (!initialized) return status("starting", false, configured, config.baseUrl, 0);
  }
  try {
    const [options, models] = await Promise.all([
      fetchImpl(`${config.baseUrl}/sdapi/v1/options`, { signal: AbortSignal.timeout(1500), redirect: "error" }),
      fetchImpl(`${config.baseUrl}/sdapi/v1/sd-models`, { signal: AbortSignal.timeout(1500), redirect: "error" })
    ]);
    if (!options.ok || !models.ok) throw new Error(`identity endpoints returned ${options.status}/${models.status}`);
    const optionsBody = await options.json(); const modelsBody = await models.json();
    if (!optionsBody || typeof optionsBody !== "object" || Array.isArray(optionsBody) || typeof optionsBody.sd_model_checkpoint !== "string" || !Array.isArray(modelsBody)) throw new Error("identity schema mismatch");
    launchStartedAt = 0; launchError = undefined;
    return status("ready", true, configured, config.baseUrl, normalizeStableDiffusionModels(modelsBody).length);
  } catch (error) {
    if (launchError) return status("error", false, configured, config.baseUrl, 0, launchError);
    if (launchStartedAt && Date.now() - launchStartedAt < 10 * 60_000) return status("starting", false, configured, config.baseUrl, 0);
    if (error instanceof Error && /identity/.test(error.message)) return status("error", false, configured, config.baseUrl, 0, `Port ${config.port} is not AUTOMATIC1111: ${error.message}`);
    return status("stopped", false, configured, config.baseUrl, 0);
  }
}
export async function startStableDiffusion() {
  const config = stableDiffusionConfig(); if (!config.enabled) throw new Error("Stable Diffusion is disabled; set STABLE_DIFFUSION_ENABLED=1.");
  if (!existsSync(config.python) || !existsSync(config.launch)) throw new Error(`AUTOMATIC1111 is not installed at ${config.root}.`);
  const current = await readStableDiffusionStatus(); if (current.online || current.state === "starting") return current;
  if (current.error?.startsWith(`Port ${config.port} is not AUTOMATIC1111`)) throw new Error(current.error);
  launchStartedAt = Date.now(); launchError = undefined;
  for (const path of [config.tempDir, join(config.cacheDir, "huggingface"), join(config.cacheDir, "torch"), join(config.cacheDir, "pip")]) mkdirSync(path, { recursive: true });
  const launched = await launchBackgroundService({ label: "AUTOMATIC1111", command: config.python, args: stableDiffusionLaunchArgs(config), cwd: config.root, logPath: stableDiffusionLogPath(), env: { ...process.env, ...PYTHON_LOG_ENV,
    COMMANDLINE_ARGS: "", PYTHONDONTWRITEBYTECODE: "1", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HOME: join(config.cacheDir, "huggingface"), TORCH_HOME: join(config.cacheDir, "torch"),
    PIP_CACHE_DIR: join(config.cacheDir, "pip"), TEMP: config.tempDir, TMP: config.tempDir } });
  if (launched.pid) { writeFileSync(config.pidFile, String(launched.pid)); watchProcessExit(launched.pid, () => { if (launchStartedAt) launchError = `AUTOMATIC1111 exited before readiness. See ${stableDiffusionLogPath()}`; }); }
  return status("starting", false, true, config.baseUrl, 0);
}
export async function ensureStableDiffusionOnline(timeoutMs = 10 * 60_000) { let current = await readStableDiffusionStatus(); if (current.online) return current; await startStableDiffusion(); const deadline = Date.now() + timeoutMs; while (Date.now() < deadline) { await new Promise(r => setTimeout(r, 2000)); current = await readStableDiffusionStatus(); if (current.online) return current; if (current.state === "error") break; } throw new Error(current.error || "AUTOMATIC1111 did not become ready."); }
export async function stopStableDiffusion() { const config = stableDiffusionConfig(); const pid = readPid(config.pidFile); if (pid && processAlive(pid)) await killProcessTree(pid); rmSync(config.pidFile, { force: true }); launchStartedAt = 0; launchError = undefined; return { ok: true, stopped: Boolean(pid), status: await readStableDiffusionStatus() }; }
export async function listStableDiffusionModels(fetchImpl: typeof fetch = fetch) { const config = stableDiffusionConfig(); const response = await fetchImpl(`${config.baseUrl}/sdapi/v1/sd-models`, { signal: AbortSignal.timeout(3000) }); if (!response.ok) throw new Error(`AUTOMATIC1111 models failed (${response.status}).`); return normalizeStableDiffusionModels(await response.json()); }
export async function listStableDiffusionScripts(fetchImpl: typeof fetch = fetch) { const config = stableDiffusionConfig(); const response = await fetchImpl(`${config.baseUrl}/sdapi/v1/scripts`, { signal: AbortSignal.timeout(3000) }); return response.ok ? response.json() : { txt2img: [], img2img: [] }; }
function readPid(path: string) { try { const value = Number(readFileSync(path, "utf8").trim()); return Number.isInteger(value) && value > 0 ? value : undefined; } catch { return undefined; } }
function status(state: StableDiffusionStatus["state"], online: boolean, configured: boolean, endpoint: string, modelCount: number, error?: string): StableDiffusionStatus { return { service: "AUTOMATIC1111", state, online, configured, endpoint, modelCount, ...(error ? { error } : {}) }; }
