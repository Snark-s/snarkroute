import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { repoRoot } from "../server-paths";
import { registerLocalCommandRuntime, registerLocalRuntimeController } from "./local-runtime-registry";

/**
 * WanGP (Y:/Приложения/WanGP) answers through its own MCP server over stdio: one bounded child
 * process started by this server, no listening port, `--offline` so a missing weight is a refusal
 * instead of a download, and an idle timer that ends the process when nothing is generating.
 * Discovery (initialize, tools/list, wangp_models, wangp_validate) touches no weights and no GPU;
 * generation goes through the Model Gateway inside a `wangp` runtime lease.
 */
export const WANGP_RUNTIME_ID = "wangp";
export const WANGP_PROVIDER = "wangp_local";
/** Without these the integration cannot discover, preflight or generate; an older contract is refused. */
export const WANGP_REQUIRED_TOOLS = ["wangp_models", "wangp_model", "wangp_validate", "wangp_generate"];
/** WanGP's own API contract: v2.1 is the one that carries wangp_validate and retry keys. */
export const WANGP_API_VERSION = "2.1";

export type WangpConfig = {
  enabled: boolean;
  root: string;
  python: string;
  script: string;
  configFile: string;
  idleShutdownMs: number;
  startupTimeoutMs: number;
  callTimeoutMs: number;
  generationTimeoutMs: number;
  maxModels: number;
};

export type WangpStatus = {
  available: boolean;
  state: "stopped" | "starting" | "ready" | "busy" | "error";
  version?: string;
  apiVersion?: string;
  tools?: string[];
  reason?: string;
};

export function wangpConfig(env: NodeJS.ProcessEnv = process.env): WangpConfig {
  const root = (env.WANGP_ROOT?.trim() || "Y:/Приложения/WanGP").replace(/[\\/]+$/, "");
  return {
    // Explicit opt-in: a heavy local engine is never enabled by a catalog refresh alone.
    enabled: env.WANGP_ENABLED === "1",
    root,
    python: join(root, "env_venv", "Scripts", "python.exe"),
    script: join(root, "wgp.py"),
    configFile: join(root, "wgp_config.json"),
    idleShutdownMs: seconds(env.WANGP_IDLE_SHUTDOWN_SEC, 120) * 1000,
    startupTimeoutMs: seconds(env.WANGP_STARTUP_TIMEOUT_SEC, 420) * 1000,
    callTimeoutMs: seconds(env.WANGP_CALL_TIMEOUT_SEC, 180) * 1000,
    generationTimeoutMs: seconds(env.WANGP_GENERATION_TIMEOUT_SEC, 3600) * 1000,
    // Each model costs one CPU-only readiness check, so the live list stays bounded.
    maxModels: 40
  };
}

/** Runs wgp.py with the command pipe moved off the standard input: otherwise its first generation hangs on Windows. */
export const WANGP_LAUNCHER = join(repoRoot, "apps", "server", "scripts", "wangp-stdio.py");

/** Offline stdio MCP: no port, no downloads, no ComfyUI, no arbitrary filesystem reads. */
export function wangpLaunchArgs(): string[] {
  return [WANGP_LAUNCHER, "--offline", "--mcp", "--mcp-transport", "stdio", "--mcp-api-version", WANGP_API_VERSION];
}

export function missingWangpInstallation(config: WangpConfig): string | undefined {
  if (!existsSync(config.python)) return `Python WanGP не найден: ${config.python}`;
  if (!existsSync(config.script)) return `wgp.py не найден: ${config.script}`;
  return undefined;
}

/** A tools/list answer is only usable when every tool this integration calls is present. */
export function missingWangpTools(tools: string[]): string[] {
  return WANGP_REQUIRED_TOOLS.filter(name => !tools.includes(name));
}

export type WangpSession = {
  client: Client;
  pid: number | null;
  tools: string[];
  version?: string;
  apiVersion?: string;
};

type LiveSession = WangpSession & { close: () => Promise<void> };

export type WangpSessionDeps = { open?: (config: WangpConfig) => Promise<LiveSession> };

let live: LiveSession | undefined;
let opening: Promise<LiveSession> | undefined;
let idleTimer: NodeJS.Timeout | undefined;
let users = 0;
let registered = false;
let statusCache: { at: number; value: WangpStatus } | undefined;
let probing: Promise<WangpStatus> | undefined;

export function registerWangpRuntime(): void {
  if (registered) return;
  registered = true;
  // Wan2.1 1.3B at 480p is the lightest declared text-to-video set; larger ones are refused by admission itself.
  registerLocalCommandRuntime({ id: WANGP_RUNTIME_ID, label: "WanGP (MCP)", demand: "heavy", recommendedFreeVramMiB: 8192, recommendedRamMiB: 8192 });
  registerLocalRuntimeController(WANGP_RUNTIME_ID, {
    status: async () => {
      const status = await wangpStatus();
      return {
        online: Boolean(live),
        state: !status.available ? status.reason ? "error" : "stopped" : users > 0 ? "busy" : live ? "ready" : "stopped",
        busy: users > 0,
        resourceClaim: users > 0 ? "active" : live ? "resident" : "none",
        detail: status.reason ?? status.version
      };
    },
    stop: async () => { await closeWangpSession(); return { ok: true }; }
  });
}

/** Start-up probe: initialize + tools/list only. No weights are read and nothing is generated. */
export async function wangpStatus(options: { ttlMs?: number; deps?: WangpSessionDeps } = {}): Promise<WangpStatus> {
  registerWangpRuntime();
  const ttl = options.ttlMs ?? 600_000;
  if (statusCache && Date.now() - statusCache.at < ttl) return statusCache.value;
  probing ??= probeWangp(options.deps).then(value => { statusCache = { at: Date.now(), value }; return value; }).finally(() => { probing = undefined; });
  return probing;
}

export function resetWangpStatusCacheForTests(): void {
  statusCache = undefined;
  probing = undefined;
  users = 0;
}

async function probeWangp(deps?: WangpSessionDeps): Promise<WangpStatus> {
  const config = wangpConfig();
  if (!config.enabled) return { available: false, state: "stopped", reason: "WanGP выключен: включите WANGP_ENABLED=1 после живого смоука." };
  const missing = missingWangpInstallation(config);
  if (missing) return { available: false, state: "stopped", reason: missing };
  try {
    return await withWangpSession(async session => {
      const absent = missingWangpTools(session.tools);
      if (absent.length) return { available: false, state: "error", reason: `MCP WanGP без инструментов: ${absent.join(", ")}`, tools: session.tools } satisfies WangpStatus;
      return { available: true, state: users > 1 ? "busy" : "ready", version: session.version, apiVersion: session.apiVersion, tools: session.tools } satisfies WangpStatus;
    }, { deps, keepAlive: false });
  } catch (error) {
    return { available: false, state: "error", reason: errorText(error) };
  }
}

/**
 * Runs inside the shared child process, starting it when needed. Concurrency is bounded by the
 * resource dispatcher (one heavy `wangp` lease at a time), not by a second queue here: the Model
 * Gateway's queue stays the only queue, and this layer only counts users for the idle shutdown.
 */
export async function withWangpSession<T>(
  run: (session: WangpSession) => Promise<T>,
  options: { signal?: AbortSignal; deps?: WangpSessionDeps; keepAlive?: boolean } = {}
): Promise<T> {
  const config = wangpConfig();
  // A supplied opener is the seam tests use; the real one must find the owner's installation first.
  const missing = options.deps?.open ? undefined : missingWangpInstallation(config);
  if (missing) throw new Error(missing);
  if (options.signal?.aborted) throw new Error("WanGP: запрос отменён до запуска.");
  const session = await ensureSession(config, options.deps);
  users += 1;
  clearIdleTimer();
  // Cancelling means the generation inside WanGP must stop too; the child owns the GPU, so it ends.
  const abort = () => { void closeWangpSession(); };
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    return await run(session);
  } finally {
    options.signal?.removeEventListener("abort", abort);
    users = Math.max(0, users - 1);
    if (users === 0) {
      if (options.keepAlive === false) await closeWangpSession();
      else scheduleIdleShutdown(config.idleShutdownMs);
    }
  }
}

async function ensureSession(config: WangpConfig, deps?: WangpSessionDeps): Promise<LiveSession> {
  if (live) return live;
  opening ??= openSession(config, deps).then(session => { live = session; return session; }).finally(() => { opening = undefined; });
  return opening;
}

async function openSession(config: WangpConfig, deps?: WangpSessionDeps): Promise<LiveSession> {
  if (deps?.open) return deps.open(config);

  const { Client: McpClient } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const transport = new StdioClientTransport({
    command: config.python,
    args: wangpLaunchArgs(),
    cwd: config.root,
    stderr: "pipe",
    env: wangpChildEnv(config)
  });
  let stderr = "";
  transport.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-8000); });
  const client = new McpClient({ name: "SnarkRoute-WanGP", version: "1" });
  try {
    await withTimeout(client.connect(transport), config.startupTimeoutMs, "WanGP MCP не ответил на initialize");
  } catch (error) {
    await transport.close().catch(() => undefined);
    throw new Error(`${errorText(error)}${stderr.trim() ? ` · ${lastLines(stderr)}` : ""}`);
  }
  const listed = await withTimeout(client.listTools(), config.callTimeoutMs, "WanGP MCP не вернул список инструментов");
  const info = client.getServerVersion();
  return {
    client,
    pid: transport.pid,
    tools: listed.tools.map(tool => tool.name),
    version: info?.version,
    apiVersion: WANGP_API_VERSION,
    close: async () => { await client.close().catch(() => undefined); await transport.close().catch(() => undefined); }
  };
}

/** The child inherits nothing that could redirect code loading, reach the network or enable a second engine. */
export function wangpChildEnv(config: Pick<WangpConfig, "root">, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const inherited = ["SystemRoot", "SystemDrive", "WINDIR", "TEMP", "TMP", "PATH", "Path", "PATHEXT", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PROGRAMFILES", "PROGRAMDATA", "NUMBER_OF_PROCESSORS", "COMSPEC"];
  const env: Record<string, string> = {};
  for (const name of inherited) {
    const value = source[name];
    if (typeof value === "string" && value) env[name] = value;
  }
  env.PYTHONUNBUFFERED = "1";
  env.PYTHONIOENCODING = "utf-8";
  env.HF_HUB_OFFLINE = "1";
  env.WANGP_ROOT = config.root;
  return env;
}

export async function closeWangpSession(): Promise<void> {
  clearIdleTimer();
  const session = live;
  live = undefined;
  if (session) await session.close().catch(() => undefined);
}

export function wangpSessionActive(): boolean {
  return Boolean(live);
}

export function wangpBusy(): boolean {
  return users > 0;
}

function scheduleIdleShutdown(delayMs: number): void {
  clearIdleTimer();
  idleTimer = setTimeout(() => { void closeWangpSession(); }, delayMs);
  idleTimer.unref?.();
}

function clearIdleTimer(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = undefined;
}

/** WanGP answers with structured content; a tool error is raised as an error, never as a result. */
export async function callWangpTool(session: WangpSession, name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
  const config = wangpConfig();
  const result = await session.client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs ?? config.callTimeoutMs });
  const blocks = Array.isArray(result.content) ? result.content as Array<{ type: string; text?: string }> : [];
  const text = blocks.filter(block => block.type === "text").map(block => block.text).join("\n");
  if (result.isError) throw new Error(`WanGP ${name}: ${text.slice(0, 2000) || "инструмент отклонил вызов."}`);
  const structured = result.structuredContent as Record<string, unknown> | undefined;
  const value = structured && Object.keys(structured).length === 1 && "result" in structured ? structured.result : structured;
  if (value && typeof value === "object") return value as Record<string, unknown>;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
  } catch { /* falls through to the structural error below */ }
  throw new Error(`WanGP ${name} вернул неструктурированный ответ.`);
}

export type WangpModel = {
  modelType: string;
  name: string;
  /** Pixel budget WanGP recommends for this model; the runner never exceeds it. */
  resolutionBudget?: number;
  fps?: number;
  framesMinimum?: number;
  framesMaximum?: number;
  framesSteps?: number;
};

/**
 * Live catalog: the text-to-video models this installation declares. Nothing is hardcoded — the
 * list, the limits and the capability filter all come from WanGP's own answer.
 */
export async function listWangpTextToVideoModels(session: WangpSession, limit = wangpConfig().maxModels): Promise<WangpModel[]> {
  const models: WangpModel[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 4 && models.length < limit; page += 1) {
    const answer = await callWangpTool(session, "wangp_models", {
      action: "search",
      arguments: {
        filters: { main_output: "video", capabilities: ["text_to_video"] },
        // One consumer-grade card: WanGP ranks the lighter and faster sets first, so a bounded list holds the ones that can actually run here.
        preferences: { speed: "fast", size: "smaller" },
        limit: Math.min(limit, 20),
        ...(cursor ? { cursor } : {})
      }
    });
    const rows = Array.isArray(answer.models) ? answer.models as Array<Record<string, unknown>> : [];
    for (const row of rows) {
      // A row carrying missing_capabilities is WanGP's nearest match, not a text-to-video model.
      if (Array.isArray(row.missing_capabilities) && row.missing_capabilities.length) continue;
      const modelType = typeof row.model_type === "string" ? row.model_type : undefined;
      if (!modelType) continue;
      models.push({
        modelType,
        name: typeof row.name === "string" ? row.name : modelType,
        resolutionBudget: numberOrUndefined(row.resolution_budget),
        fps: numberOrUndefined(row.fps),
        framesMinimum: numberOrUndefined(row.frames_minimum),
        framesMaximum: numberOrUndefined(row.frames_maximum),
        framesSteps: numberOrUndefined(row.frames_steps)
      });
      if (models.length >= limit) break;
    }
    cursor = answer.has_more === true && typeof answer.next_cursor === "string" ? answer.next_cursor : undefined;
    if (!cursor) break;
  }
  return models;
}

export type WangpReadiness = {
  /** The weights for this model are on this computer and a generation may be submitted. */
  ready: boolean;
  /** WanGP accepts this model for a text-only generation; false means it demands media inputs. */
  supported: boolean;
  status?: string;
  reason?: string;
};

/**
 * Are this model's weights already on the computer? `wangp_validate` answers on the CPU without
 * submitting, downloading or loading anything: it reports checkpoint availability, and it refuses
 * outright a model that needs reference media, which is a structural answer, not a failure.
 * One model per call — a batch where one task is refused returns no tasks at all.
 */
export async function wangpWeightsReady(session: WangpSession, modelType: string, probe: Record<string, unknown> = {}): Promise<WangpReadiness> {
  try {
    const answer = await callWangpTool(session, "wangp_validate", {
      settings: { model_type: modelType, prompt: "readiness probe", ...probe },
      detail: "summary"
    });
    const task = Array.isArray(answer.tasks) ? answer.tasks[0] as Record<string, unknown> | undefined : undefined;
    if (!task) return { ready: false, supported: false, reason: validationProblem(answer) ?? "WanGP не принял настройки без медиавходов." };
    const availability = task && typeof task.availability === "object" && task.availability ? task.availability as Record<string, unknown> : undefined;
    const status = typeof availability?.status === "string" ? availability.status : undefined;
    if (availability?.available === true) return { ready: true, supported: true, status };
    return { ready: false, supported: true, status, reason: status === "missing" ? "веса не скачаны" : `веса недоступны (${status ?? "состояние неизвестно"})` };
  } catch (error) {
    return { ready: false, supported: false, reason: errorText(error) };
  }
}

/** The first error WanGP reported about the settings, in its own words. */
function validationProblem(answer: Record<string, unknown>): string | undefined {
  const diagnostics = Array.isArray(answer.diagnostics) ? answer.diagnostics as Array<Record<string, unknown>> : [];
  const problem = diagnostics.find(item => item.severity === "error") ?? diagnostics[0];
  return typeof problem?.message === "string" ? problem.message.slice(0, 400) : undefined;
}

/** The owner's own save_path, read (never written) from wgp_config.json: where generated media appears. */
export function wangpOutputRoots(config: WangpConfig = wangpConfig()): string[] {
  const keys = ["save_path", "image_save_path", "audio_save_path", "mesh_save_path"];
  const values = new Set<string>();
  try {
    const raw = JSON.parse(readFileSync(config.configFile, "utf8")) as Record<string, unknown>;
    for (const key of keys) {
      const value = raw[key];
      if (typeof value === "string" && value.trim()) values.add(value.trim());
    }
  } catch { /* an unreadable config means the documented default below */ }
  if (!values.size) values.add("outputs");
  return [...values].map(value => isAbsolute(value) ? resolve(value) : resolve(config.root, value));
}

/**
 * WanGP v2.1 names result files in its virtual roots (`@outputs/clip.mp4`). Only a file inside a
 * declared output root is accepted; anything else is a structural error, not a result.
 */
export function resolveWangpMediaPath(value: string, config: WangpConfig = wangpConfig()): string | undefined {
  const raw = String(value ?? "").trim();
  if (!raw) return undefined;
  const roots = wangpOutputRoots(config);
  const virtual = /^@outputs(\d*)\/(.+)$/i.exec(raw.replace(/\\/g, "/"));
  const candidates = virtual
    ? roots.map(root => resolve(root, virtual[2]))
    : [isAbsolute(raw) ? resolve(raw) : resolve(config.root, raw)];
  return candidates.find(candidate => roots.some(root => inside(root, candidate)) && existsSync(candidate));
}

/** Every file the finished job reports, in order, resolved to real local files. */
export function wangpResultMediaPaths(job: Record<string, unknown>, config: WangpConfig = wangpConfig()): string[] {
  const found: string[] = [];
  const visit = (value: unknown, key: string): void => {
    if (Array.isArray(value)) { for (const item of value) visit(item, key); return; }
    if (value && typeof value === "object") { for (const [name, child] of Object.entries(value)) visit(child, name); return; }
    if (typeof value !== "string") return;
    if (!/^(output_file|output_files|path|paths|source_path)$/.test(key)) return;
    const resolved = resolveWangpMediaPath(value, config);
    if (resolved && !found.includes(resolved) && /\.(mp4|webm|mkv|mov|gif)$/i.test(resolved)) found.push(resolved);
  };
  visit(job, "");
  return found;
}

function inside(root: string, candidate: string): boolean {
  const rest = relative(root, candidate);
  return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest);
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function seconds(value: string | undefined, fallback: number): number {
  const parsed = Number((value ?? "").trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 24 * 3600) : fallback;
}

function lastLines(text: string, count = 4): string {
  return text.trim().split(/\r?\n/).filter(Boolean).slice(-count).join(" | ").slice(0, 1200);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${message} за ${Math.round(timeoutMs / 1000)} с.`)), timeoutMs); timer.unref?.(); })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
