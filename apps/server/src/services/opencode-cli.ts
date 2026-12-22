import { rememberedProgramAnswer } from "./cli-version-memory";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { killProcessTree } from "./background-process";

/**
 * OpenCode CLI (official repository anomalyco/opencode, npm package @opencode/cli) as a non-interactive coding agent.
 * Facts used here were read from the CLI source on 20.11.2026 (packages/cli/src/commands/commands.ts, run/run.ts,
 * run/noninteractive.ts): `opencode run` reads the whole message from stdin when no message argument is given, works in
 * `process.env.PWD ?? process.cwd()`, `--standalone` starts a private server for the run, `--format json` prints one JSON
 * object per line ({type, timestamp, sessionID, ...}: text, tool_use, step_start, step_finish, retry, error), a permission
 * request that no rule allows is rejected without `--auto`, and the exit code is 1 on failure. Configuration arrives in
 * OPENCODE_CONFIG_CONTENT; free OpenCode Zen models work without an account unless OPENCODE_DISABLE_FREE_MODELS is set.
 */

export const OPENCODE_INSTALL_COMMAND = "npm install -g @opencode/cli@latest";
export const OPENCODE_DEFAULT_MODEL = "opencode/deepseek-v4.1-flash-free";

export type OpenCodeFailureCode = "CLI_NOT_INSTALLED" | "RATE_LIMITED" | "FREE_LIMIT" | "QUOTA" | "MODEL_UNAVAILABLE" | "AUTH" | "CANCELLED" | "TIMEOUT" | "CLI_ERROR";
export class OpenCodeCliError extends Error {
  constructor(readonly code: OpenCodeFailureCode, message: string, readonly details: { sessionId?: string; exitCode?: number | null } = {}) { super(message); }
}

/** How to start the CLI without a cmd shell: `node <bin>.cjs` for the npm package, or the standalone binary. */
export type OpenCodeCommand = { command: string; prefix: string[]; source: string };

export function resolveOpenCodeCommand(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): OpenCodeCommand | undefined {
  const configured = env.AGENT_OPS_OPENCODE_BIN?.trim();
  if (configured) return configured.endsWith(".cjs") || configured.endsWith(".js") ? { command: process.execPath, prefix: [configured], source: "AGENT_OPS_OPENCODE_BIN" } : { command: configured, prefix: [], source: "AGENT_OPS_OPENCODE_BIN" };
  const npmRoots = [env.APPDATA ? join(env.APPDATA, "npm", "node_modules") : undefined, env.npm_config_prefix ? join(env.npm_config_prefix, "node_modules") : undefined].filter((root): root is string => Boolean(root));
  for (const root of npmRoots) {
    // The published package (2.3.2, 20.11.2026) ships the native bin/opencode.exe; the dev tree has a .cjs launcher.
    const native = join(root, "@opencode", "cli", "bin", "opencode.exe");
    if (exists(native)) return { command: native, prefix: [], source: `npm ${native}` };
    const bin = join(root, "@opencode", "cli", "bin", "opencode.cjs");
    if (exists(bin)) return { command: process.execPath, prefix: [bin], source: `npm ${bin}` };
  }
  const home = env.USERPROFILE ?? env.HOME ?? homedir();
  for (const name of ["opencode.exe", "opencode"]) {
    const path = join(home, ".opencode", "bin", name);
    if (exists(path)) return { command: path, prefix: [], source: path };
  }
  return undefined;
}

/** The free models OpenCode Zen serves without an account (provider "opencode", id ending in -free). */
export function isFreeOpenCodeModel(model: string): boolean {
  return /^opencode\/[\w.-]+-free$/.test(model) || model === "opencode/big-pickle";
}

export type OpenCodeRule = { action: string; resource: string; effect: "allow" | "deny" | "ask" };
export type OpenCodeRunRequest = {
  workdir: string; prompt: string; model: string; title: string; rules: OpenCodeRule[];
  extraEnv?: Record<string, string>; timeoutMs: number; signal?: AbortSignal;
  onEvent?: (event: OpenCodeEvent) => void;
};
export type OpenCodeEvent = { type: "tool"; tool: string; status: string; input: unknown; output?: string; error?: string } | { type: "text"; text: string } | { type: "retry"; message: string } | { type: "session"; sessionId: string };
export type OpenCodeRunResult = { text: string; sessionId: string; usage: { inputTokens: number; outputTokens: number; steps: number }; costUsd: number; tools: Array<{ tool: string; status: string }> };

export function openCodeEnv(request: Pick<OpenCodeRunRequest, "workdir" | "rules" | "extraEnv">, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // The CLI resolves its directory from PWD before cwd; both point at the task's workspace.
  return { ...base, ...(request.extraEnv ?? {}), PWD: request.workdir, OPENCODE_CONFIG_CONTENT: JSON.stringify({ permissions: request.rules }) };
}

export function openCodeRunArgs(request: Pick<OpenCodeRunRequest, "model" | "title">): string[] {
  return ["run", "--standalone", "--format", "json", "--model", request.model, "--title", request.title.slice(0, 80), "--archived"];
}

/** Error text of a failed run → a failure class. */
export function classifyOpenCodeFailure(text: string): OpenCodeFailureCode {
  // OpenCode Zen's FreeUsageLimitError (to-session-error.ts): "Free usage limit reached. Connect a provider or subscribe…".
  if (/free usage limit|FreeUsageLimitError/i.test(text)) return "FREE_LIMIT";
  if (/\b429\b|rate.?limit|too many requests/i.test(text)) return "RATE_LIMITED";
  if (/quota|limit reached|insufficient|credits|billing|payment required|\b402\b/i.test(text)) return "QUOTA";
  if (/unauthori[sz]ed|\b401\b|\b403\b|reconnect opencode|sign in/i.test(text)) return "AUTH";
  if (/model unavailable|unknown model|model .*not found|no such model/i.test(text)) return "MODEL_UNAVAILABLE";
  return "CLI_ERROR";
}

type ParseState = { texts: string[]; errors: string[]; sessionId: string; input: number; output: number; steps: number; cost: number; tools: Array<{ tool: string; status: string }> };
export function newParseState(): ParseState { return { texts: [], errors: [], sessionId: "", input: 0, output: 0, steps: 0, cost: 0, tools: [] }; }

const rec = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;

/** One line of `--format json`; unknown lines are ignored. */
export function parseOpenCodeLine(line: string, state: ParseState, emit: (event: OpenCodeEvent) => void = () => undefined): void {
  let event: Record<string, unknown>;
  try { event = JSON.parse(line) as Record<string, unknown>; } catch { return; }
  if (typeof event.sessionID === "string" && event.sessionID && !state.sessionId) { state.sessionId = event.sessionID; emit({ type: "session", sessionId: state.sessionId }); }
  const part = rec(event.part);
  switch (event.type) {
    case "text": if (typeof part.text === "string" && part.text) { state.texts.push(part.text); emit({ type: "text", text: part.text }); } break;
    case "tool_use": {
      const tool = typeof part.tool === "string" ? part.tool : "tool", status = String(rec(part.state).status ?? "unknown");
      state.tools.push({ tool, status });
      emit({ type: "tool", tool, status, input: rec(part.state).input, output: typeof rec(part.state).output === "string" ? String(rec(part.state).output).slice(0, 2000) : undefined, error: typeof rec(part.state).error === "string" ? String(rec(part.state).error) : undefined });
      break;
    }
    case "step_finish": {
      const tokens = rec(part.tokens);
      state.steps += 1; state.input += num(tokens.input); state.output += num(tokens.output) + num(tokens.reasoning); state.cost += num(part.cost);
      break;
    }
    case "retry": { const message = String(rec(event.error).message ?? ""); if (message) emit({ type: "retry", message }); break; }
    case "error": { const message = String(rec(event.error).message ?? "unknown error"); state.errors.push(message); break; }
  }
}

export async function runOpenCode(request: OpenCodeRunRequest, options: { command?: OpenCodeCommand; spawnImpl?: typeof spawn; onSpawn?: (pid: number) => void; env?: NodeJS.ProcessEnv } = {}): Promise<OpenCodeRunResult> {
  if (request.signal?.aborted) throw new OpenCodeCliError("CANCELLED", "Отменено до запуска OpenCode.");
  const resolved = options.command ?? resolveOpenCodeCommand(options.env);
  if (!resolved) throw new OpenCodeCliError("CLI_NOT_INSTALLED", `OpenCode CLI не установлена. Установка: ${OPENCODE_INSTALL_COMMAND}`);
  let child: ChildProcess;
  try {
    child = (options.spawnImpl ?? spawn)(resolved.command, [...resolved.prefix, ...openCodeRunArgs(request)],
      { cwd: request.workdir, env: openCodeEnv(request, options.env ?? process.env), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  } catch (error) { throw new OpenCodeCliError("CLI_NOT_INSTALLED", `OpenCode CLI не запускается: ${error instanceof Error ? error.message : error}`); }
  if (child.pid) options.onSpawn?.(child.pid);
  const state = newParseState();
  let stderr = "", failure: OpenCodeCliError | undefined;
  const stop = (error: OpenCodeCliError) => { failure ??= error; if (child.exitCode === null && child.pid) void killProcessTree(child.pid).catch(() => child.kill()); };
  const emit = (event: OpenCodeEvent) => { try { request.onEvent?.(event); } catch { /* logging must not break the run */ } };
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(request.prompt);
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", chunk => { if (stderr.length < 8000) stderr += String(chunk); });
  const lines = createInterface({ input: child.stdout! });
  lines.on("line", line => parseOpenCodeLine(line, state, emit));
  const onAbort = () => stop(new OpenCodeCliError("CANCELLED", "OpenCode остановлен поручителем."));
  request.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => stop(new OpenCodeCliError("TIMEOUT", `OpenCode не уложился в ${Math.round(request.timeoutMs / 1000)} с.`)), request.timeoutMs);
  let exitCode: number | null;
  try {
    exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", error => reject(new OpenCodeCliError("CLI_NOT_INSTALLED", `OpenCode CLI не запускается (${(error as NodeJS.ErrnoException).code ?? error.message}). Установка: ${OPENCODE_INSTALL_COMMAND}`)));
      child.once("close", code => resolve(code));
    });
    await new Promise(resolve => setImmediate(resolve));
  } finally { clearTimeout(timer); request.signal?.removeEventListener("abort", onAbort); lines.close(); }
  if (failure) throw new OpenCodeCliError(failure.code, failure.message, { sessionId: state.sessionId, exitCode });
  const text = state.texts.join("").trim();
  if (exitCode !== 0 || state.errors.length) {
    const message = (state.errors.join("\n") || stderr || `OpenCode завершился с кодом ${exitCode}`).slice(0, 2000);
    throw new OpenCodeCliError(classifyOpenCodeFailure(message), message, { sessionId: state.sessionId, exitCode });
  }
  return { text, sessionId: state.sessionId, usage: { inputTokens: state.input, outputTokens: state.output, steps: state.steps }, costUsd: state.cost, tools: state.tools };
}

/** `opencode --version` within a few seconds; undefined when the CLI does not start. */
export async function openCodeVersion(command: OpenCodeCommand, spawnImpl: typeof spawn = spawn): Promise<string | undefined> {
  const read = () => new Promise<string | undefined>(resolve => {
    let out = "", child: ChildProcess;
    try { child = spawnImpl(command.command, [...command.prefix, "--version"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true }); } catch { resolve(undefined); return; }
    const timer = setTimeout(() => { child.kill(); resolve(undefined); }, 30_000);
    child.stdout?.on("data", chunk => { out += String(chunk); });
    child.once("error", () => { clearTimeout(timer); resolve(undefined); });
    child.once("close", code => { clearTimeout(timer); resolve(code === 0 ? out.trim().split(/\r?\n/)[0] || "unknown" : undefined); });
  });
  return spawnImpl === spawn ? rememberedProgramAnswer(`opencode ${command.command} ${command.prefix.join(" ")}`, command.command, read) : read();
}
