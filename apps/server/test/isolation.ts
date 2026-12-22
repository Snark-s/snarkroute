/**
 * Tests never reach the owner's running Workshop. Loaded before every test file (vitest.config.ts).
 *
 * Blocked: registered service ports (service-endpoints.json) and every host except this computer, programs that live in
 * the owner's application folders or open windows, writes outside the temporary folder, the owner's keys and home folder.
 * A test may still use a registered port when it listens on it itself. Extra network needs a deliberate
 * `SNARKROUTE_TEST_ALLOW_LIVE=1`, which no script sets.
 *
 * Every refusal is a plain error with the word «Изоляция тестов» and, when SNARKROUTE_TEST_ISOLATION_LOG is set, a line there.
 */
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
/** The mark lives on the built-in module: a reused worker keeps its patches while globalThis starts afresh. */
const state = fs as unknown as { [mark: symbol]: boolean | undefined }, MARK = Symbol.for("snarkroute.test-isolation");
const live = process.env.SNARKROUTE_TEST_ALLOW_LIVE === "1";

export class IsolationError extends Error {
  readonly code = "TEST_ISOLATION";
  constructor(what: string) { super(`Изоляция тестов: ${what}`); this.name = "IsolationError"; }
}

const log = process.env.SNARKROUTE_TEST_ISOLATION_LOG;
/** appendFileSync itself goes through the patched functions; the guard's own line must not judge itself. */
let reporting = false;
function refuse(kind: string, what: string): IsolationError {
  if (log) {
    const test = (globalThis as { __vitest_worker__?: { filepath?: string } }).__vitest_worker__?.filepath ?? "";
    reporting = true;
    try { fs.appendFileSync(log, `${JSON.stringify({ kind, what, test: test && path.relative(repo, test) })}\n`); } finally { reporting = false; }
  }
  return new IsolationError(what);
}

/** Every port of the Workshop's own registry, whatever its shape. */
export function registeredPorts(text: string): Set<number> {
  const ports = new Set<number>();
  const walk = (value: unknown, key = ""): void => {
    if (typeof value === "number" && /port/i.test(key)) ports.add(value);
    else if (typeof value === "string") for (const match of value.matchAll(/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{2,5})/g)) ports.add(Number(match[1]));
    else if (value && typeof value === "object") for (const [name, child] of Object.entries(value)) walk(child, name);
  };
  walk(JSON.parse(text));
  return ports;
}

const same = (value: string) => path.resolve(value).toLowerCase();
const within = (target: string, root: string) => target === root || target.startsWith(root + path.sep);
const loopback = (host: string) => /^(localhost|127(?:\.\d+){3}|::1|\[::1\]|0\.0\.0\.0|::|::ffff:127(?:\.\d+){3})$/i.test(host);
/** Where the owner's programs live; the Workshop's own checkout is judged by the other rules. */
const OWNER_FOLDERS = /^(?:[a-z]:)?[\\/]*(?:приложения|snarkbridge|personacore)(?:[\\/]|$)/i;
export const ownerProgram = (value: string) => OWNER_FOLDERS.test(value.replace(/^"|"$/g, "")) || /(?:^|[\\/])explorer(?:\.exe)?$/i.test(value);

if (!live && !state[MARK]) {
  const own = new Set<number>();
  state[MARK] = true;
  const blocked = registeredPorts(fs.readFileSync(path.join(repo, "service-endpoints.json"), "utf8"));
  // Not in the registry, but real on this computer: ComfyUI, Ollama, Blender and Unreal bridges, the SnarkBridge listener.
  for (const port of [8188, 11434, 9876, 8000, 55561, 47767, 5432, 6379]) blocked.add(port);

  // ---- keys and personal folders
  for (const name of Object.keys(process.env)) if (/(?:API_?KEY|_TOKEN|_SECRET|PASSWORD|_AUTH)$/i.test(name)) delete process.env[name];
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "home-"));
  for (const name of ["USERPROFILE", "HOME"]) process.env[name] = home;
  for (const [name, folder] of [["APPDATA", "Roaming"], ["LOCALAPPDATA", "Local"]] as const) { process.env[name] = path.join(home, "AppData", folder); fs.mkdirSync(process.env[name]!, { recursive: true }); }

  // The registry of this run names no real program folder, so a route under test cannot find one.
  const registry = JSON.parse(fs.readFileSync(path.join(repo, "service-endpoints.json"), "utf8")) as { paths?: Record<string, string> };
  for (const name of Object.keys(registry.paths ?? {})) registry.paths![name] = path.join(home, "programs", name);
  process.env.SNARKROUTE_PORT_REGISTRY = path.join(home, "service-endpoints.json");
  fs.writeFileSync(process.env.SNARKROUTE_PORT_REGISTRY, JSON.stringify(registry));
  process.env.SNARKBRIDGE_HOME = path.join(home, "SnarkBridge");
  process.env.SNARKROUTE_RADAR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "radar-data-"));
  process.env.SNARKROUTE_REPO_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cache-"));
  process.env.SNARKROUTE_SERVER_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "server-data-"));
  // A worker thread keeps the real environment for native calls, so the function itself is replaced.
  (os as { homedir: () => string }).homedir = () => home;

  // ---- network
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
    this.once("listening", () => { const address = this.address(); if (address && typeof address === "object") { own.add(address.port); this.once("close", () => own.delete(address.port)); } });
    return listen.apply(this, args as never);
  } as typeof listen;
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = typeof first === "object" && first ? first as { port?: number | string; host?: string; path?: string } : typeof first === "number" || /^\d+$/.test(String(first)) ? { port: Number(first), host: typeof args[1] === "string" ? args[1] : "localhost" } : { path: String(first) };
    if (!options.path) {
      const host = String(options.host ?? "localhost"), port = Number(options.port);
      const problem = !loopback(host) ? `сеть ${host}:${port}` : blocked.has(port) && !own.has(port) ? `работающая служба ${host}:${port}` : undefined;
      if (problem) { const error = Object.assign(refuse("network", problem), { code: "ECONNREFUSED" }); process.nextTick(() => this.destroy(error)); return this; }
    }
    return connect.apply(this, args as never);
  } as typeof connect;

  // ---- programs
  const guard = (command: unknown, args: unknown, options: unknown) => {
    const words = [String(command), ...(Array.isArray(args) ? args.map(String) : [])];
    const cwd = (Array.isArray(args) ? options : args) as { cwd?: unknown } | undefined;
    const bad = words.find(ownerProgram) ?? (typeof cwd?.cwd === "string" && ownerProgram(cwd.cwd) ? cwd.cwd : undefined);
    if (bad) throw refuse("program", `запуск ${bad}`);
  };
  const module = childProcess as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "fork"]) {
    const original = module[name]!;
    const wrapped = function (this: unknown, ...args: unknown[]) { guard(args[0], args[1], args[2]); return original.apply(this, args); };
    // promisify(execFile) relies on a hidden symbol of the original.
    for (const symbol of Object.getOwnPropertySymbols(original)) Object.defineProperty(wrapped, symbol, { value: (...args: unknown[]) => { guard(args[0], args[1], args[2]); return (original as unknown as Record<symbol, (...rest: unknown[]) => unknown>)[symbol]!(...args); } });
    module[name] = wrapped;
  }

  // ---- files
  const temp = [os.tmpdir(), fs.realpathSync(os.tmpdir()), process.env.SNARKROUTE_TEST_TEMP ?? os.tmpdir()].map(same);
  const caches = [path.join(repo, "node_modules"), path.join(repo, "apps/server/node_modules")].map(same);
  const target = (value: unknown): string | undefined => {
    if (value instanceof URL) return value.protocol === "file:" ? fileURLToPath(value) : undefined;
    if (Buffer.isBuffer(value)) return value.toString();
    return typeof value === "string" ? value : undefined;
  };
  const forbidden = (value: unknown) => {
    const file = target(value);
    if (!file || /^\\\\[.?]\\pipe\\/i.test(file) || /^(?:nul|\\\\\.\\nul|\/dev\/null)$/i.test(file)) return undefined;
    const full = same(file.replace(/^\\\\\?\\/, ""));
    return [...temp, ...caches].some(root => within(full, root)) ? undefined : full;
  };
  const writes = (flags: unknown) => typeof flags === "number" ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0 : typeof flags === "string" && /[wa+]/.test(flags);
  // Index of the argument that is written to; both ends of a rename leave their place.
  const table: Record<string, number[]> = { writeFile: [0], appendFile: [0], mkdir: [0], rm: [0], rmdir: [0], unlink: [0], truncate: [0], chmod: [0], utimes: [0], rename: [0, 1], copyFile: [1], cp: [1], link: [1], symlink: [1], mkdtemp: [0], createWriteStream: [0] };
  const check = (name: string, args: unknown[]) => {
    if (reporting) return undefined;
    // mkdir of a folder that already exists changes nothing.
    for (const index of table[name] ?? []) { const place = forbidden(args[index]); if (place && !(name === "mkdir" && fs.existsSync(place))) return refuse("write", `запись ${place}`); }
    if (name === "open" && writes(args[1])) { const place = forbidden(args[0]); if (place) return refuse("write", `запись ${place}`); }
    return undefined;
  };
  const wrap = (holder: Record<string, unknown>, style: "sync" | "callback" | "promise") => {
    for (const name of [...Object.keys(table), "open"]) {
      const key = style === "sync" ? `${name}Sync` : name, original = holder[key] as ((...args: unknown[]) => unknown) | undefined;
      if (typeof original !== "function") continue;
      const wrapped = function (this: unknown, ...args: unknown[]) {
        const error = check(name, args);
        if (!error) return original.apply(this, args);
        if (style === "promise") return Promise.reject(error);
        const done = args.at(-1);
        if (style === "callback" && name !== "createWriteStream" && typeof done === "function") { process.nextTick(() => (done as (reason: Error) => void)(error)); return undefined; }
        throw error;
      };
      for (const symbol of Object.getOwnPropertySymbols(original)) Object.defineProperty(wrapped, symbol, Object.getOwnPropertyDescriptor(original, symbol)!);
      holder[key] = wrapped;
    }
  };
  wrap(fs as unknown as Record<string, unknown>, "sync");
  wrap(fs as unknown as Record<string, unknown>, "callback");
  wrap(fs.promises as unknown as Record<string, unknown>, "promise");
  syncBuiltinESMExports();
}
