import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { localServiceHome, localServiceUrl } from "./local-service-endpoints";

/**
 * YuE2 Studio 5.5 (native C++ engine, GGUF weights): a desktop app the owner opens from the
 * Workshop tile. It serves its own window, /health and MCP on the registry port `yue2_studio`.
 * The older WSL Python service (`yue2`, runtime of the supervisor) is left as it was.
 */
export type Yue2StudioStatus = {
  installed: boolean;
  running: boolean;
  status: "unavailable" | "stopped" | "starting" | "ready" | "error";
  engineReachable?: boolean;
  error?: string;
};

type Health = { status?: string; runtime?: string; service_executable?: string; settings_error?: string | null; music_engine?: { reachable?: boolean } };

export type Yue2StudioDeps = {
  home: () => string | undefined;
  url: () => string;
  exists: (path: string) => boolean;
  fetchHealth: (url: string) => Promise<Health | undefined>;
  launch: (exe: string, cwd: string) => Promise<void>;
  delay: (ms: number) => Promise<void>;
};

const EXE = "YuE2-Studio.exe";

const defaultDeps: Yue2StudioDeps = {
  home: () => localServiceHome("yue2_studio"),
  url: () => localServiceUrl("yue2_studio"),
  exists: existsSync,
  fetchHealth: async (url) => {
    try {
      const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1500), redirect: "error" });
      if (!response.ok) return undefined;
      return await response.json() as Health;
    } catch { return undefined; }
  },
  launch: (exe, cwd) => new Promise<void>((resolve, reject) => {
    const child = spawn(exe, [], { cwd, detached: true, stdio: "ignore", windowsHide: false });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  }),
  delay: (ms) => new Promise(resolve => setTimeout(resolve, ms))
};

function exePath(deps: Yue2StudioDeps): string | undefined {
  const home = deps.home();
  if (!home) return undefined;
  const exe = join(home, EXE);
  return deps.exists(exe) ? exe : undefined;
}

/** The port answers as this Studio only when /health names its own executable. */
function isStudio(health: Health | undefined): health is Health {
  return !!health && health.status === "ok" && health.runtime === "native"
    && typeof health.service_executable === "string"
    && health.service_executable.replace(/\\/g, "/").toLowerCase().endsWith(`/${EXE.toLowerCase()}`);
}

export async function readYue2StudioStatus(deps: Yue2StudioDeps = defaultDeps): Promise<Yue2StudioStatus> {
  const installed = !!exePath(deps);
  const health = await deps.fetchHealth(deps.url());
  if (isStudio(health)) {
    return { installed, running: true, status: health.settings_error ? "error" : "ready",
      engineReachable: health.music_engine?.reachable === true, error: health.settings_error ?? undefined };
  }
  if (health) return { installed, running: false, status: "error", error: `Порт YuE2 Studio занят другой программой: ${deps.url()}` };
  return { installed, running: false, status: installed ? "stopped" : "unavailable" };
}

/** Opens the Studio window; a running Studio is left as it is. */
export async function openYue2Studio(deps: Yue2StudioDeps = defaultDeps, waitMs = 30_000): Promise<Yue2StudioStatus & { started: boolean }> {
  const before = await readYue2StudioStatus(deps);
  if (before.running) return { ...before, started: false };
  if (before.status === "error") throw new Error(before.error);
  const exe = exePath(deps);
  if (!exe) throw new Error(`YuE2 Studio не установлена: нет ${EXE} в ${deps.home() ?? "(путь yue2_studio не задан)"}`);
  await deps.launch(exe, deps.home()!);
  for (let waited = 0; waited < waitMs; waited += 500) {
    await deps.delay(500);
    const state = await readYue2StudioStatus(deps);
    if (state.running) return { ...state, started: true };
  }
  return { installed: true, running: false, status: "starting", started: true };
}
