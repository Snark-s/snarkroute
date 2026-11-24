import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { killProcessTree } from "./background-process";

/**
 * Qoder CLI (npm @qoder-ai/qodercli, publisher qoder.com / Alibaba; docs.qoder.com/cli) as a non-interactive coding agent.
 * Facts used here were read from the docs and the installed 1.1.94 bundle on 21.11.2026:
 *   - `qodercli -p` reads the prompt from stdin, `-w` sets the working directory, `--output-format stream-json` prints
 *     Claude-Code-style events: `assistant` messages with `tool_use` content, and a final `result`
 *     ({subtype, is_error, result, num_turns, usage, total_credits});
 *   - permissions: `--allowed-tools` / `--disallowed-tools` rules (`Read`, `Edit`, `Bash(pnpm test:*)`, `WebFetch`); in
 *     headless mode a permission that would ask is denied;
 *   - `qodercli status -o json` → `{"logged_in": …}` without a model call; sign-in is the owner's (`qodercli login`).
 */
export const QODER_INSTALL_COMMAND = "npm install -g @qoder-ai/qodercli@latest";
export const QODER_LOGIN_COMMAND = "qodercli login";

export type QoderFailureCode = "CLI_NOT_INSTALLED" | "NOT_LOGGED_IN" | "RATE_LIMITED" | "QUOTA" | "MODEL_UNAVAILABLE" | "CANCELLED" | "TIMEOUT" | "CLI_ERROR";
export class QoderCliError extends Error {
  constructor(readonly code: QoderFailureCode, message: string, readonly details: { sessionId?: string; exitCode?: number | null } = {}) { super(message); }
}

export type QoderCommand = { command: string; prefix: string[]; source: string };

/** `node <npm>/@qoder-ai/qodercli/bundle/qodercli.js`, without a cmd shell; AGENT_OPS_QODER_BIN overrides. */
export function resolveQoderCommand(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): QoderCommand | undefined {
  const configured = env.AGENT_OPS_QODER_BIN?.trim();
  if (configured) return /\.(c?js|mjs)$/.test(configured) ? { command: process.execPath, prefix: [configured], source: "AGENT_OPS_QODER_BIN" } : { command: configured, prefix: [], source: "AGENT_OPS_QODER_BIN" };
  for (const root of [env.APPDATA ? join(env.APPDATA, "npm", "node_modules") : undefined, env.npm_config_prefix ? join(env.npm_config_prefix, "node_modules") : undefined]) {
    if (!root) continue;
    const bin = join(root, "@qoder-ai", "qodercli", "bundle", "qodercli.js");
    if (exists(bin)) return { command: process.execPath, prefix: [bin], source: `npm ${bin}` };
  }
  return undefined;
}

export type QoderRunRequest = {
  workdir: string; prompt: string; model?: string; allowedTools: string[]; disallowedTools: string[];
  /** The built-in tools the run has at all (--tools); everything else (Agent, ImageGen, Cron…, Workflow) is absent. */
  tools: string[];
  extraEnv?: Record<string, string>; timeoutMs: number; signal?: AbortSignal; onEvent?: (event: QoderEvent) => void;
};
export type QoderEvent = { type: "tool"; tool: string; input: unknown } | { type: "text"; text: string } | { type: "session"; sessionId: string };
export type QoderRunResult = { text: string; sessionId: string; turns: number; usage: { inputTokens: number; outputTokens: number }; credits: number; tools: string[] };

export function qoderRunArgs(request: Pick<QoderRunRequest, "workdir" | "model" | "allowedTools" | "disallowedTools" | "tools">): string[] {
  return ["-p", "--output-format", "stream-json", "-w", request.workdir, "--no-session-persistence",
    // An agent run never updates the CLI under the owner's feet.
    "--settings", JSON.stringify({ general: { enableAutoUpdate: false } }),
    // No MCP servers from the owner's ~/.qoder in agent runs (checked live 24.11.2026: mcp_servers [] with these flags).
    "--mcp-config", JSON.stringify({ mcpServers: {} }), "--strict-mcp-config",
    ...(request.model ? ["--model", request.model] : []),
    ...(request.allowedTools.length ? ["--allowed-tools", request.allowedTools.join(",")] : []),
    ...(request.disallowedTools.length ? ["--disallowed-tools", request.disallowedTools.join(",")] : []),
    // Variadic: kept last so it cannot swallow another flag; the prompt arrives through stdin.
    "--tools", ...(request.tools.length ? request.tools : [""])];
}

export function classifyQoderFailure(text: string): QoderFailureCode {
  if (/not logged in|please run \/login|unauthori[sz]ed|\b401\b|sign in/i.test(text)) return "NOT_LOGGED_IN";
  if (/\b429\b|rate.?limit|too many requests/i.test(text)) return "RATE_LIMITED";
  // Messages in the 1.1.94 bundle: «Billing daily count exceeded», «User quota exhausted», «Access resets at {time}.»
  if (/quota|daily count exceeded|credits?\b.*(exhaust|insufficient|run out|not enough|limit)|usage limit|limit reached|daily limit|monthly limit|upgrade your plan|access resets at/i.test(text)) return "QUOTA";
  if (/model .*(not found|unavailable|not supported)|unknown model/i.test(text)) return "MODEL_UNAVAILABLE";
  return "CLI_ERROR";
}

type ParseState = { texts: string[]; result?: string; isError?: boolean; errors: string[]; sessionId: string; turns: number; input: number; output: number; credits: number; tools: string[] };
export function newQoderState(): ParseState { return { texts: [], errors: [], sessionId: "", turns: 0, input: 0, output: 0, credits: 0, tools: [] }; }
const rec = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;

/** One stream-json line (Claude-Code-compatible events); unknown lines are ignored. */
export function parseQoderLine(line: string, state: ParseState, emit: (event: QoderEvent) => void = () => undefined): void {
  let event: Record<string, unknown>;
  try { event = JSON.parse(line) as Record<string, unknown>; } catch { return; }
  if (typeof event.session_id === "string" && event.session_id && !state.sessionId) { state.sessionId = event.session_id; emit({ type: "session", sessionId: state.sessionId }); }
  if (event.type === "assistant") {
    for (const item of Array.isArray(rec(event.message).content) ? rec(event.message).content as unknown[] : []) {
      const part = rec(item);
      if (part.type === "tool_use" && typeof part.name === "string") { state.tools.push(part.name); emit({ type: "tool", tool: part.name, input: part.input }); }
      else if (part.type === "text" && typeof part.text === "string" && part.text) { state.texts.push(part.text); emit({ type: "text", text: part.text }); }
    }
  } else if (event.type === "result") {
    state.isError = event.is_error === true;
    if (typeof event.result === "string") state.result = event.result;
    for (const error of Array.isArray(event.errors) ? event.errors : []) state.errors.push(String(error));
    if (typeof event.error_message === "string") state.errors.push(event.error_message);
    state.turns = num(event.num_turns); state.credits = num(event.total_credits);
    const usage = rec(event.usage);
    state.input = num(usage.input_tokens) + num(usage.cache_read_input_tokens); state.output = num(usage.output_tokens);
  }
}

export async function runQoder(request: QoderRunRequest, options: { command?: QoderCommand; spawnImpl?: typeof spawn; onSpawn?: (pid: number) => void; env?: NodeJS.ProcessEnv } = {}): Promise<QoderRunResult> {
  if (request.signal?.aborted) throw new QoderCliError("CANCELLED", "Отменено до запуска Qoder.");
  const resolved = options.command ?? resolveQoderCommand(options.env);
  if (!resolved) throw new QoderCliError("CLI_NOT_INSTALLED", `Qoder CLI не установлена. Установка: ${QODER_INSTALL_COMMAND}`);
  let child: ChildProcess;
  try {
    child = (options.spawnImpl ?? spawn)(resolved.command, [...resolved.prefix, ...qoderRunArgs(request)],
      { cwd: request.workdir, env: { ...(options.env ?? process.env), ...(request.extraEnv ?? {}) }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  } catch (error) { throw new QoderCliError("CLI_NOT_INSTALLED", `Qoder CLI не запускается: ${error instanceof Error ? error.message : error}`); }
  if (child.pid) options.onSpawn?.(child.pid);
  const state = newQoderState();
  let stderr = "", stdoutTail = "", failure: QoderCliError | undefined;
  const stop = (error: QoderCliError) => { failure ??= error; if (child.exitCode === null && child.pid) void killProcessTree(child.pid).catch(() => child.kill()); };
  const emit = (event: QoderEvent) => { try { request.onEvent?.(event); } catch { /* logging must not break the run */ } };
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(request.prompt);
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", chunk => { if (stderr.length < 8000) stderr += String(chunk); });
  const lines = createInterface({ input: child.stdout! });
  lines.on("line", line => { if (!line.trimStart().startsWith("{")) stdoutTail = (stdoutTail + "\n" + line).slice(-2000); parseQoderLine(line, state, emit); });
  const onAbort = () => stop(new QoderCliError("CANCELLED", "Qoder остановлен поручителем."));
  request.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => stop(new QoderCliError("TIMEOUT", `Qoder не уложился в ${Math.round(request.timeoutMs / 1000)} с.`)), request.timeoutMs);
  let exitCode: number | null;
  try {
    exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", error => reject(new QoderCliError("CLI_NOT_INSTALLED", `Qoder CLI не запускается (${(error as NodeJS.ErrnoException).code ?? error.message}). Установка: ${QODER_INSTALL_COMMAND}`)));
      child.once("close", code => resolve(code));
    });
    await new Promise(resolve => setImmediate(resolve));
  } finally { clearTimeout(timer); request.signal?.removeEventListener("abort", onAbort); lines.close(); }
  if (failure) throw new QoderCliError(failure.code, failure.message, { sessionId: state.sessionId, exitCode });
  const text = (state.result ?? state.texts.join("\n")).trim();
  if (exitCode !== 0 || state.isError) {
    // Plain-text errors such as «Not logged in · Please run /login» arrive outside the JSON stream (ANSI colours removed).
    const message = (state.errors.join("\n") || (state.isError ? state.result : "") || stdoutTail || stderr || `Qoder завершился с кодом ${exitCode}`).replace(/\u001b\[[0-9;]*m/g, "").trim().slice(0, 2000);
    throw new QoderCliError(classifyQoderFailure(message), message, { sessionId: state.sessionId, exitCode });
  }
  return { text, sessionId: state.sessionId, turns: state.turns, usage: { inputTokens: state.input, outputTokens: state.output }, credits: state.credits, tools: state.tools };
}

/** `qodercli status -o json`: version and login without a model call; undefined when the CLI does not start. */
export async function qoderStatus(command: QoderCommand, spawnImpl: typeof spawn = spawn): Promise<{ version?: string; loggedIn: boolean; raw: Record<string, unknown> } | undefined> {
  return new Promise(resolve => {
    let out = "", child: ChildProcess;
    try { child = spawnImpl(command.command, [...command.prefix, "status", "-o", "json"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true }); } catch { resolve(undefined); return; }
    const timer = setTimeout(() => { child.kill(); resolve(undefined); }, 30_000);
    child.stdout?.on("data", chunk => { out += String(chunk); });
    child.once("error", () => { clearTimeout(timer); resolve(undefined); });
    child.once("close", () => {
      clearTimeout(timer);
      try { const raw = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)) as Record<string, unknown>; resolve({ version: typeof raw.version === "string" ? raw.version : undefined, loggedIn: raw.logged_in === true, raw }); }
      catch { resolve(undefined); }
    });
  });
}
