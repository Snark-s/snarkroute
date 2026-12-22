import { execFile } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { launchSource, versionDiagnostics } from "./workshop-version";

/**
 * Versions of every application of the Workshop, read from the places that already own them: the SnarkDeploy manifest
 * (which applications exist and where), service-endpoints.json (their ports), Git and the process table. Read-only:
 * nothing is built, restarted or stored. Command lines are used only to find the process and never leave this module.
 */
export type ComponentVersion = {
  id: string; label: string; installed: boolean;
  version?: string; revision?: string; changedAt?: string; localChanges?: number;
  /** running: a process was found; not_found: none was recognised, which is not proof that the program is closed. */
  process: "running" | "not_found" | "unknown"; startedAt?: string;
  restart: "needed" | "no" | "unknown"; reason?: string;
  /** When the output it runs was built, and whether its own sources are newer. Only for programs that have a build. */
  builtAt?: string; rebuild?: "needed" | "no";
  /** The commit that was checked out when the process started: what it loaded, as opposed to what is on disk now. */
  runningRevision?: string;
  /** The answer of a registered service against the version the registry expects. */
  api?: { state: "ok" | "mismatch" | "silent"; expected: number; actual?: number };
};
export type ProcessInfo = { pid: number; startedAt: string; command: string; ports: number[] };
type Endpoint = { port: number; protocol?: string; healthPath?: string; apiVersion?: number; identity?: { field: string; value: string } };
type Manifest = {
  variables: Record<string, { default?: string }>;
  components: Array<{ id: string; label?: string; path: string }>;
  services?: Array<{ component: string; registry_service?: string }>;
};

const CODE = new Set([".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".ps1", ".cmd", ".bat"]);
const SKIP = new Set(["node_modules", ".venv", "venv", ".git", "__pycache__", "dist", "build", "data", "logs", "models", "output", "outputs", "tests", "test", "docs"]);
export const isRunningCode = (path: string) => CODE.has(extname(path).toLowerCase()) && !/\.(test|spec)\./.test(path)
  && !path.split(/[\\/]/).slice(0, -1).some(part => SKIP.has(part.toLowerCase()));

export function expandPath(value: string, variables: Manifest["variables"], env: NodeJS.ProcessEnv = process.env): string {
  let result = value;
  for (let round = 0; round < 12 && result.includes("{{"); round += 1)
    result = result.replace(/\{\{(\w+)\}\}/g, (all, key: string) => env[key] || variables[key]?.default || all);
  return resolve(result);
}

function run(file: string, args: string[], cwd?: string, timeout = 8_000): Promise<string> {
  return new Promise((done, fail) => execFile(file, args, { cwd, timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
    (error, stdout) => error ? fail(error) : done(String(stdout))));
}
const git = (cwd: string, ...args: string[]) => run("git", ["--no-optional-locks", "-c", "core.quotepath=false", ...args], cwd);

/** Processes with their start time and listening ports (Windows). */
export async function readProcesses(): Promise<ProcessInfo[] | undefined> {
  const script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ports=@{}; Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | % { $ports[[int]$_.OwningProcess]=@($ports[[int]$_.OwningProcess])+[int]$_.LocalPort };"
    + "ConvertTo-Json -Compress -Depth 3 @(Get-CimInstance Win32_Process | ? { $_.CreationDate } | % { @{ pid=[int]$_.ProcessId; startedAt=$_.CreationDate.ToUniversalTime().ToString('o'); command=\"$($_.ExecutablePath) $($_.CommandLine)\"; ports=@($ports[[int]$_.ProcessId] | ? { $_ }) } })";
  try { return JSON.parse(await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], undefined, 20_000)) as ProcessInfo[]; }
  catch { return undefined; }
}

const plain = (path: string) => path.replaceAll("/", "\\").replace(/\\{2,}/g, "\\").toLowerCase();
/** Agents, editors and archivers mention an application's folder without being that application. */
const VISITOR = /\b(codex|claude|git|robocopy|snarkdeploy|code|explorer)(\.exe|\.js|\.mjs|\.py)?["\s]/i;
export function findProcess(processes: ProcessInfo[], path: string, port?: number): ProcessInfo | undefined {
  const folder = plain(path);
  const own = processes.filter(item => port !== undefined && item.ports.includes(port));
  const found = own.length ? own : processes.filter(item => {
    const at = plain(item.command).indexOf(folder);
    return at >= 0 && /^["'\\\s]?$/.test(plain(item.command).charAt(at + folder.length)) && !VISITOR.test(item.command);
  });
  return found.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))[0];
}

/** The commit HEAD pointed to at that moment. A reflog younger than the process cannot tell, so it says nothing. */
async function revisionAt(path: string, at: string): Promise<string | undefined> {
  try {
    const first = (await git(path, "log", "-g", "--format=%gd", "--date=iso-strict", "HEAD")).trim().split("\n").at(-1);
    const since = Date.parse(/@\{(.+)\}$/.exec(first ?? "")?.[1] ?? "");
    if (!(since <= Date.parse(at))) return undefined;
    return (await git(path, "rev-parse", `HEAD@{${at}}`)).trim().slice(0, 12) || undefined;
  } catch { return undefined; }
}

async function newestOf(root: string, budget: { left: number }, tests: boolean): Promise<number | undefined> {
  let latest: number | undefined;
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (budget.left-- <= 0 || entry.name === "node_modules") break;
    const path = join(root, entry.name);
    const time = entry.isDirectory() ? await newestOf(path, budget, tests) : entry.isFile() && (tests || !/\.(test|spec)\./.test(entry.name)) ? (await stat(path).catch(() => undefined))?.mtimeMs : undefined;
    if (time !== undefined && (latest === undefined || time > latest)) latest = time;
  }
  return latest;
}
/** Programs with a build script, `src` and an output folder; everything else runs from its sources and has no build time. */
async function buildState(path: string): Promise<Pick<ComponentVersion, "builtAt" | "rebuild">> {
  const scripts = await readFile(join(path, "package.json"), "utf8").then(text => (JSON.parse(text) as { scripts?: Record<string, string> }).scripts, () => undefined);
  if (!scripts?.build) return {};
  const [source, ...outputs] = await Promise.all([newestOf(join(path, "src"), { left: 5_000 }, false), ...["dist", "build"].map(name => newestOf(join(path, name), { left: 5_000 }, true))]);
  const built = Math.max(...outputs.map(time => time ?? -Infinity));
  return Number.isFinite(built) ? { builtAt: new Date(built).toISOString(), ...(source !== undefined ? { rebuild: source > built ? "needed" as const : "no" as const } : {}) } : {};
}

export async function serviceApi(service: Endpoint, fetchImpl: typeof fetch = fetch): Promise<ComponentVersion["api"]> {
  if (!service.apiVersion || service.protocol !== "http" || !service.healthPath) return undefined;
  const expected = service.apiVersion;
  try {
    const response = await fetchImpl(`http://127.0.0.1:${service.port}${service.healthPath}`, { redirect: "error", signal: AbortSignal.timeout(3000) });
    const body = await response.json() as Record<string, unknown>;
    if (service.identity && body[service.identity.field] !== service.identity.value) return { state: "mismatch", expected };
    const actual = typeof body.apiVersion === "number" ? body.apiVersion : undefined;
    // An answer without a version comes from a program that never declared one: the registry's word is then all there is.
    return { state: actual !== undefined && actual !== expected ? "mismatch" : response.ok ? "ok" : "silent", expected, ...(actual !== undefined ? { actual } : {}) };
  } catch { return { state: "silent", expected }; }
}

async function declaredVersion(path: string): Promise<string | undefined> {
  const text = (name: string) => readFile(join(path, name), "utf8").catch(() => "");
  try { const version = JSON.parse(await text("package.json")).version; if (typeof version === "string") return version; } catch { /* no package.json */ }
  const project = (await text("pyproject.toml")).match(/^version\s*=\s*["']([^"']+)["']/m)?.[1];
  return project ?? ((await text("VERSION")).trim().split(/\r?\n/)[0]?.slice(0, 40) || undefined);
}

/** Newest program file for an application kept without Git; bounded, so a huge folder cannot hang the check. */
async function newestCode(root: string, budget = { left: 4_000 }, depth = 0): Promise<number | undefined> {
  let latest: number | undefined;
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (budget.left-- <= 0) break;
    const path = join(root, entry.name);
    const time = entry.isDirectory() ? (depth < 3 && !SKIP.has(entry.name.toLowerCase()) ? await newestCode(path, budget, depth + 1) : undefined)
      : entry.isFile() && isRunningCode(entry.name) ? (await stat(path).catch(() => undefined))?.mtimeMs : undefined;
    if (time !== undefined && (latest === undefined || time > latest)) latest = time;
  }
  return latest;
}

export async function readComponent(item: { id: string; label: string; path: string; port?: number; service?: Endpoint }, processes: ProcessInfo[] | undefined, fetchImpl?: typeof fetch): Promise<ComponentVersion> {
  const base = { id: item.id, label: item.label };
  if (!(await stat(item.path).catch(() => undefined))?.isDirectory()) return { ...base, installed: false, process: "unknown", restart: "unknown", reason: "Папка не найдена" };
  const active = processes && findProcess(processes, item.path, item.port);
  const [version, build, api] = await Promise.all([declaredVersion(item.path), buildState(item.path), active && item.service ? serviceApi(item.service, fetchImpl) : undefined]);
  const result: ComponentVersion = { ...base, installed: true, version, ...build, ...(api ? { api } : {}),
    process: !processes ? "unknown" : active ? "running" : "not_found", startedAt: active?.startedAt, restart: "unknown" };
  const started = active && Date.parse(active.startedAt);
  const top = await git(item.path, "rev-parse", "--show-toplevel").then(value => realpath(value.trim())).catch(() => undefined);
  // A folder that merely lies inside somebody else's repository has no revision of its own.
  if (top && plain(top) === plain(await realpath(item.path))) {
    try {
      const [revision, changedAt] = (await git(item.path, "log", "-1", "--format=%H%n%cI")).trim().split("\n");
      const dirty = (await git(item.path, "status", "--porcelain", "-z", "--untracked-files=no", "--no-renames")).split("\0").filter(Boolean).map(line => line.slice(3));
      Object.assign(result, { revision: revision!.slice(0, 12), changedAt: new Date(changedAt!).toISOString(), localChanges: dirty.length });
      if (started) {
        result.runningRevision = await revisionAt(item.path, active!.startedAt);
        const merged = (await git(item.path, "diff", "--name-only", "-z", `HEAD@{${active!.startedAt}}`, "HEAD")).split("\0").filter(isRunningCode);
        // Committing code that already ran is not a change: the file itself must be newer than the process, or gone.
        const newer = await Promise.all([...new Set([...merged, ...dirty.filter(isRunningCode)])]
          .map(async path => ((await stat(join(item.path, path)).catch(() => undefined))?.mtimeMs ?? Infinity) > started));
        const count = newer.filter(Boolean).length;
        result.restart = count ? "needed" : "no";
        if (count) result.reason = `После запуска изменились файлы программы: ${count}`;
      }
    } catch { result.reason = "Git не ответил"; }
  } else {
    const newest = await newestCode(item.path);
    if (newest !== undefined) result.changedAt = new Date(newest).toISOString();
    if (started && newest !== undefined) { result.restart = newest > started ? "needed" : "no"; if (newest > started) result.reason = "Файлы программы новее запуска"; }
  }
  if (!active) { result.restart = processes ? "no" : "unknown"; }
  return result;
}

/** Component ids of the manifest and service ids of the registry differ in a few places. */
const SERVICE_OF: Record<string, string> = { personacore: "persona_bridge", snarkbridge: "snarkbridge_mcp", bonsai: "bonsai_inference", qwen4: "qwen4_inference" };
const serviceId = (component: string, manifest: Manifest, registry: Record<string, Endpoint>) =>
  manifest.services?.find(entry => entry.component === component && entry.registry_service && registry[entry.registry_service])?.registry_service
  ?? [SERVICE_OF[component], component.replaceAll("-", "_")].find(id => id && registry[id]);

async function readRegistries(root: string) {
  const [manifest, endpoints] = await Promise.all([
    readFile(join(root, "deploy/snarkdeploy/manifest.json"), "utf8").then(text => JSON.parse(text) as Manifest),
    readFile(join(root, "service-endpoints.json"), "utf8").then(text => JSON.parse(text) as { services: Record<string, Endpoint>; paths?: Record<string, string> }),
  ]);
  return { manifest, services: endpoints.services, paths: endpoints.paths ?? {} };
}

/**
 * The lists of applications that must agree: the SnarkDeploy manifest (what is copied), service-endpoints.json (ports and
 * folders) and the ports the server itself uses. Names only what contradicts; nothing is corrected.
 */
export async function registryDrift(root: string, used: Record<string, number> = {}, env: NodeJS.ProcessEnv = process.env): Promise<{ state: "ok" | "warning" | "unknown"; problems: string[] }> {
  try {
    const { manifest, services, paths } = await readRegistries(root), problems: string[] = [];
    for (const service of manifest.services ?? []) {
      if (service.registry_service && !services[service.registry_service]) problems.push(`Копирование знает службу ${service.registry_service}, а реестр портов нет`);
      if (service.component && !manifest.components.some(item => item.id === service.component)) problems.push(`Служба ссылается на неизвестное приложение ${service.component}`);
    }
    const owners = new Map<number, string>();
    for (const [id, service] of Object.entries(services)) { const other = owners.get(service.port); if (other) problems.push(`Порт ${service.port} записан за ${other} и ${id}`); owners.set(service.port, id); }
    for (const [id, port] of Object.entries(used)) if (!services[id]) problems.push(`${id} не записан в реестре портов`); else if (services[id]!.port !== port) problems.push(`${id}: сервер использует порт ${port}, в реестре ${services[id]!.port}`);
    for (const [id, value] of Object.entries(paths)) {
      const path = resolve(root, value), component = manifest.components.find(item => item.id.replaceAll("-", "_") === id);
      if (!(await stat(path).catch(() => undefined))) problems.push(`${id}: папки ${path} нет`);
      if (component && plain(expandPath(component.path, manifest.variables, env)) !== plain(path)) problems.push(`${id}: копируется ${expandPath(component.path, manifest.variables, env)}, а запускается ${path}`);
    }
    return { state: problems.length ? "warning" : "ok", problems };
  } catch { return { state: "unknown", problems: [] }; }
}

export async function componentVersions(root: string, deps: { fetchImpl?: typeof fetch; ports?: Record<string, number>; processes?: () => Promise<ProcessInfo[] | undefined>; env?: NodeJS.ProcessEnv; startedAt?: string; own?: typeof versionDiagnostics } = {}) {
  const [{ manifest, services: registry }, processes, registries] = await Promise.all([readRegistries(root), (deps.processes ?? readProcesses)(), registryDrift(root, deps.ports, deps.env)]);
  const items = manifest.components.map(item => {
    const id = serviceId(item.id, manifest, registry), service = id ? registry[id] : undefined;
    return { id: item.id, label: item.label ?? item.id, path: expandPath(item.path, manifest.variables, deps.env), port: service?.port, service };
  });
  const components: ComponentVersion[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < items.length) {
      const index = next++, item = items[index]!;
      if (item.id !== "snarkroute") { components[index] = await readComponent(item, processes, deps.fetchImpl); continue; }
      // This very server: its launch stamp is exact, so it is compared by fingerprint and not by file dates.
      const [own, versions] = await Promise.all([readComponent(item, undefined), (deps.own ?? versionDiagnostics)(root)]);
      const stale = [versions.server.state === "warning" && "исходники сервера новее запущенных", versions.packages.state === "warning" && "пакеты требуют сборки", versions.frontend.state === "warning" && "интерфейс требует пересборки"].filter(Boolean);
      components[index] = { ...own, process: "running", startedAt: deps.startedAt, runningRevision: launchSource()?.revision.slice(0, 12), builtAt: versions.frontend.publishedAt,
        rebuild: versions.packages.state === "warning" || versions.frontend.state === "warning" ? "needed" : "no",
        restart: stale.length ? "needed" : versions.server.state === "ok" ? "no" : "unknown", ...(stale.length ? { reason: stale.join(", ") } : {}) };
    }
  }));
  return { checkedAt: new Date().toISOString(), components, registries };
}
