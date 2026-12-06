import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { repoRoot } from "../server-paths";
import { registerLocalRuntimeController, registerLocalRuntimeEndpoint } from "./local-runtime-registry";
import { registerServiceLogProvider } from "./service-logs";
import { localServiceHome, localServicePort } from "./local-service-endpoints";
import { launchBackgroundService, PYTHON_LOG_ENV } from "./background-process";

/*
 * Tove (Шорёк), Factory (Фабрика), Бужа and Dance2Music: independent Python applications next to SnarkRoute.
 * The Мастерская only starts them through their own single-instance launchers and asks them
 * to stop through their own shutdown API. Their state comes from their health endpoints
 * (identity-checked), never from a PID alone. They are detached, so closing the Мастерская
 * or restarting SnarkRoute does not stop them.
 */

export type AutonomousAppId = "tove" | "factory" | "buzha" | "dance2music";
export type AutonomousAppState = "stopped" | "starting" | "ready" | "working" | "paused" | "paused_gpu" | "error" | "stopping" | "unavailable";

export type AutonomousAppStatus = {
  id: AutonomousAppId;
  state: AutonomousAppState;
  running: boolean;
  url: string;
  mode?: string;
  automation?: boolean;
  pid?: number;
  current?: { title?: string; kind?: string } | null;
  error?: string;
};

type Definition = {
  id: AutonomousAppId; service: string; label: string; port: number; dir: string; module: string;
  /** Interpreter of the app's own environment (relative to dir); default AUTONOMOUS_APPS_PYTHON or "python". */
  python?: string;
  /** The app's log, relative to dir; default data/logs/<module>.log. */
  log?: string;
  /** How long a start may take before it is reported as failed; default 45 s. */
  startTimeoutMs?: number;
};

const appsRoot = () => join(repoRoot, "..", "..", "Приложения");

export const autonomousApps: Record<AutonomousAppId, Definition> = {
  tove: { id: "tove", service: "tove", label: "Шорёк", port: Number(process.env.TOVE_PORT ?? 4890),
    dir: process.env.TOVE_DIR ?? join(appsRoot(), "Tove"), module: "tove" },
  factory: { id: "factory", service: "factory", label: "Фабрика", port: Number(process.env.FACTORY_PORT ?? 4891),
    dir: process.env.FACTORY_DIR ?? join(appsRoot(), "Factory"), module: "factory" },
  buzha: { id: "buzha", service: "buzha", label: "Бужа", port: localServicePort("buzha"),
    dir: localServiceHome("buzha") ?? join(appsRoot(), "Бужа"), module: "buzha" },
  // Dance2Music: dance → music research app. Its GPU stages queue for dispatcher leases with the agent
  // token it gets here; a cold start imports torch, hence the longer start timeout.
  dance2music: { id: "dance2music", service: "dance2music", label: "Dance2Music", port: localServicePort("dance2music"),
    dir: localServiceHome("dance2music") ?? join(appsRoot(), "Dance2Music"), module: "d2m",
    python: join(".venv", "Scripts", "python.exe"), log: join("logs", "dance2music.log"), startTimeoutMs: 150_000 }
};

export function isAutonomousAppId(id: string): id is AutonomousAppId {
  return id === "tove" || id === "factory" || id === "buzha" || id === "dance2music";
}

type Deps = {
  portOpen: (port: number) => Promise<boolean>;
  fetchJson: (url: string, init?: RequestInit) => Promise<{ ok: boolean; body: any }>;
  spawnLauncher: (definition: Definition) => void | Promise<void>;
  installed: (definition: Definition) => boolean;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  /** Where the owner's last start/stop intent is kept, so a keep-alive never overrides a deliberate stop. */
  intentFile: () => string;
};

/** "run" unless someone deliberately stopped the app; a reboot or crash leaves the intent at "run". */
export type AutonomousAppIntent = "run" | "stopped";

const startedAt = new Map<AutonomousAppId, number>();
const stoppingAt = new Map<AutonomousAppId, number>();
const inflight = new Map<AutonomousAppId, Promise<AutonomousAppStatus>>();

const defaultDeps: Deps = {
  portOpen: (port) => new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (value: boolean) => { socket.destroy(); resolve(value); };
    socket.setTimeout(600);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  }),
  fetchJson: async (url, init) => {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(3000) });
    return { ok: response.ok, body: await response.json().catch(() => ({})) };
  },
  spawnLauncher: async (definition) => {
    // The app's own launcher is idempotent and detaches the daemon; this child exits right away.
    const python = definition.python ? join(definition.dir, definition.python) : process.env.AUTONOMOUS_APPS_PYTHON ?? "python";
    const { SNARKROUTE_LAUNCHER_TOKEN: _token, API_PORT: _apiPort, ...env } = process.env;
    // Every app agent learns at start who it is in SnarkRoute and where the capability catalog lives.
    const { agentOpsLaunchEnv } = await import("../agent-ops");
    const agentEnv = await agentOpsLaunchEnv("app", definition.id, definition.id);
    if (definition.id === "buzha") {
      // The bureau has no worker or provider credentials. The gateway owns inference.
      const safeEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
        /^(path|pathext|systemroot|windir|comspec|temp|tmp|userprofile|appdata|localappdata|home|lang|buzha_data_dir)$/i.test(key)));
      await launchBackgroundService({ label: "Бужа", command: python, args: ["server.py", "--no-browser"],
        cwd: definition.dir, logPath: join(definition.dir, "data", "logs", "buzha.log"),
        env: { ...safeEnv, ...PYTHON_LOG_ENV, ...agentEnv, SNARKROUTE_PORT_REGISTRY: process.env.SNARKROUTE_PORT_REGISTRY || join(repoRoot, "service-endpoints.json") } });
      return;
    }
    const child = spawn(python, ["-m", `${definition.module}.launcher`, "start", "--json"], {
      cwd: definition.dir, detached: true, env: { ...env, ...agentEnv }, stdio: "ignore", windowsHide: true
    });
    child.on("error", () => undefined);
    child.unref();
  },
  installed: (definition) => existsSync(definition.id === "buzha" ? join(definition.dir, "server.py") : join(definition.dir, definition.module, "launcher.py"))
    && (!definition.python || existsSync(join(definition.dir, definition.python))),
  now: () => Date.now(),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  intentFile: () => join(repoRoot, "data", "autonomous-apps-intent.json")
};

function readIntents(): Partial<Record<AutonomousAppId, AutonomousAppIntent>> {
  try { return JSON.parse(readFileSync(deps.intentFile(), "utf8")) ?? {}; } catch { return {}; }
}

function writeIntent(id: AutonomousAppId, intent: AutonomousAppIntent): void {
  try {
    const file = deps.intentFile();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ ...readIntents(), [id]: intent }, null, 2), "utf8");
  } catch { /* best effort: a missing intent file means "run" */ }
}

export function autonomousAppIntent(id: AutonomousAppId): AutonomousAppIntent {
  return readIntents()[id] === "stopped" ? "stopped" : "run";
}

let deps: Deps = defaultDeps;
export function setAutonomousAppDeps(overrides: Partial<Deps> | null) {
  // Test doubles must never write the real owner intent: a fake "stop" would disable the keep-alive.
  const isolatedIntent = () => join(tmpdir(), `snarkroute-autonomous-intent-${process.pid}.json`);
  deps = overrides ? { ...defaultDeps, intentFile: isolatedIntent, ...overrides } : defaultDeps;
  startedAt.clear(); stoppingAt.clear(); inflight.clear();
}

const HEALTH_STATES: AutonomousAppState[] = ["starting", "ready", "working", "paused", "paused_gpu", "error", "stopping"];

export async function readAutonomousAppStatus(id: AutonomousAppId): Promise<AutonomousAppStatus> {
  const definition = autonomousApps[id];
  const url = `http://127.0.0.1:${definition.port}`;
  const base = { id, url };
  if (!deps.installed(definition)) return { ...base, state: "unavailable", running: false, error: `Приложение не найдено: ${definition.dir}` };
  const recent = (stamps: Map<AutonomousAppId, number>, windowMs: number) => stamps.has(id) && stamps.get(id)! > deps.now() - windowMs;
  const starting = recent(startedAt, 60_000);
  const stopping = recent(stoppingAt, 180_000);
  if (!await deps.portOpen(definition.port)) {
    stoppingAt.delete(id);
    return { ...base, state: starting ? "starting" : "stopped", running: false };
  }
  try {
    const { ok, body } = await deps.fetchJson(`${url}/api/health`);
    if (!ok || body?.service !== definition.service || id === "buzha" && (body.ok !== true || body.apiVersion !== 1 || body.automation !== false)) {
      return { ...base, state: "unavailable", running: id !== "buzha", error: `Порт ${definition.port} занят другим процессом или health ${definition.label} несовместим` };
    }
    startedAt.delete(id);
    const state: AutonomousAppState = stopping ? "stopping" : HEALTH_STATES.includes(body.state) ? body.state : "error";
    return { ...base, state, running: true, mode: body.mode, ...(id === "buzha" ? { automation: false } : {}), pid: body.pid, current: body.current ?? null, ...(body.error ? { error: String(body.error) } : {}) };
  } catch (error) {
    return { ...base, state: starting ? "starting" : id === "buzha" ? "unavailable" : "error", running: id !== "buzha", error: `health не отвечает: ${error instanceof Error ? error.message : error}` };
  }
}

export async function startAutonomousApp(id: AutonomousAppId, timeoutMs = autonomousApps[id].startTimeoutMs ?? 45_000): Promise<AutonomousAppStatus> {
  const pending = inflight.get(id);
  if (pending) return pending; // repeated clicks never start a second instance
  const run = (async () => {
    writeIntent(id, "run");
    const before = await readAutonomousAppStatus(id);
    if (before.state === "unavailable") throw new Error(before.error ?? "Приложение недоступно");
    if (before.running) return before;
    startedAt.set(id, deps.now());
    await deps.spawnLauncher(autonomousApps[id]);
    const deadline = deps.now() + timeoutMs;
    while (deps.now() < deadline) {
      const status = await readAutonomousAppStatus(id);
      if (status.running && status.state !== "starting") return status;
      await deps.wait(500);
    }
    throw new Error(`${autonomousApps[id].label} не ответил на health за ${Math.round(timeoutMs / 1000)} с — см. data/logs в папке приложения`);
  })().finally(() => inflight.delete(id));
  inflight.set(id, run);
  return run;
}

export async function stopAutonomousApp(id: AutonomousAppId, waitMs = 20_000): Promise<AutonomousAppStatus> {
  const definition = autonomousApps[id];
  const before = await readAutonomousAppStatus(id);
  if (before.state === "unavailable") throw new Error(before.error ?? "Порт занят другим процессом — не останавливаю чужой процесс");
  if (!before.running) return before;
  // The app finishes its current action, journals it and exits by itself.
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (id === "buzha") {
    const session = await deps.fetchJson(`${before.url}/api/session`);
    if (!session.ok || typeof session.body?.token !== "string" || !session.body.token) throw new Error("Бужа не подтвердила свою сессию; остановка отменена");
    headers["X-Buzha-Token"] = session.body.token;
  }
  const { ok } = await deps.fetchJson(`${before.url}/api/system/shutdown`, { method: "POST", headers, body: "{}" });
  if (!ok) throw new Error(`${definition.label} не принял команду остановки`);
  writeIntent(id, "stopped");
  stoppingAt.set(id, deps.now());
  const deadline = deps.now() + waitMs;
  while (deps.now() < deadline) {
    if (!await deps.portOpen(definition.port)) { stoppingAt.delete(id); return { ...before, state: "stopped", running: false, current: null }; }
    await deps.wait(500);
  }
  return readAutonomousAppStatus(id); // still finishing its current action: "stopping"
}

let registered = false;
/** Expose both apps in the Local Process Manager with health-based state and safe start/stop. */
export function registerAutonomousApps() {
  if (registered) return;
  registered = true;
  for (const definition of Object.values(autonomousApps)) {
    registerLocalRuntimeEndpoint({ id: definition.id, label: definition.label, endpoint: `http://127.0.0.1:${definition.port}`,
      provider: "autonomous-app", demand: "none", claimsOnStart: false, source: "builtin" });
    // Both apps keep their own log (their daemons run under pythonw, without a console).
    registerServiceLogProvider({ id: definition.id, label: definition.label, sources: () => [
      { id: "app", title: definition.log ? basename(definition.log) : `${definition.module}.log`,
        path: join(definition.dir, definition.log ?? join("data", "logs", `${definition.module}.log`)), owner: "own-file" }
    ] });
    registerLocalRuntimeController(definition.id, {
      start: () => startAutonomousApp(definition.id),
      stop: () => stopAutonomousApp(definition.id),
      status: async () => {
        const status = await readAutonomousAppStatus(definition.id);
        return {
          online: status.running && status.state !== "unavailable",
          state: status.state === "working" ? "busy" : status.state === "paused" || status.state === "paused_gpu" ? "ready"
            : status.state === "unavailable" ? "error" : status.state === "stopping" ? "busy" : status.state,
          busy: status.state === "working",
          detail: [status.mode ? `режим ${status.mode}` : "", status.current?.title ?? "", status.error ?? ""].filter(Boolean).join(" · ")
        };
      }
    });
  }
}
