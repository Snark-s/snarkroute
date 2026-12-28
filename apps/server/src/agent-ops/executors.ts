import { CodexCliError, codexWindowsSandboxMode, runCodexExec, type CodexExecResult } from "../services/codex-cli";
import { ClaudeCliError, runClaudeCode, type ClaudeCodeResult } from "../services/claude-code-cli";
import { claudeEventWindow } from "../services/claude-quota";
import { codexQuotaWindows } from "../services/codex-windows";
import { QODER_INSTALL_COMMAND, QODER_LOGIN_COMMAND, QoderCliError, qoderStatus, resolveQoderCommand, runQoder, type QoderCommand } from "../services/qoder-cli";
import { OPENCODE_DEFAULT_MODEL, OPENCODE_INSTALL_COMMAND, OpenCodeCliError, isFreeOpenCodeModel, openCodeVersion, resolveOpenCodeCommand, runOpenCode, type OpenCodeCommand, type OpenCodeFailureCode, type OpenCodeRule } from "../services/opencode-cli";
import type { ResourceRequest } from "./resources";
import type { AgentPolicy, AgentTask, ExecutorTier, FailureClass, TaskKind, AgentToolCall, ModelCall } from "./types";
import {randomUUID} from "node:crypto";
import {basename} from "node:path";
import { fileURLToPath } from "node:url";
import type { AdvancedModel, AutomaticModelTier } from "./advanced-executors";
import { selectAutomaticModel } from "./advanced-executors";

export function foremanHookSettings() {
  const script = fileURLToPath(new URL("../../../../scripts/foreman-registry.mjs", import.meta.url)).replaceAll("\\", "/");
  const command = (event: string) => `"${process.execPath.replaceAll("\\", "/")}" "${script}" --hook ${event}`;
  return { hooks: Object.fromEntries([["SessionStart", "session"], ["UserPromptSubmit", "prompt"], ["Stop", "stop"]].map(([event, mode]) => [event, [{ hooks: [{ type: "command", command: command(mode!), timeout: 20 }] }]])) };
}

/**
 * Executor adapters: one transport each, no routing or queue logic. Any new
 * executor (another CLI, a specialised agent) registers the same interface.
 */

export type ExecutorProfile = {
  kinds: TaskKind[];
  editsFiles: boolean;
  shell: boolean;
  maxContextTokens: number;
  quality: "basic" | "normal" | "high";
  /** Where a run can stop early when the owner needs the computer back. */
  pause: "none" | "stage_boundary";
  /** free/paid: cloud executors outside the subscriptions (OpenCode free models, API models of the catalog). */
  costTier: ExecutorTier;
  /** Lower runs first among equally suitable executors of one tier. */
  order: number;
  /** D-22: runs only when no other suitable executor is free, after the local model too (free OpenRouter models). */
  lastResort?: boolean;
  /** Executors whose permission also permits this one (any of them). */
  permissionBase?: string | string[];
  gatewayManaged?: boolean;
  /** Never chosen by ranking alone: only when the task names this executor. */
  explicitOnly?: boolean;
  /** The adapter handles cancellation and cleans up its own container before releasing workspace locks. */
  settlesAbort?: boolean;
  /** Existing scoped tool shell may be selected automatically after a real accepted workspace probe. */
  automaticAfterVerification?: boolean;
  /**
   * Works only in a task's working folder (cloud tool loops, CLI coding agents). The router must not offer it to a task
   * without a workspace: it would fail on its first line ("работает только в рабочей папке задачи").
   */
  requiresWorkspace?: boolean;
  /** Searches and reads the live web when the task's permissions allow network. */
  web?: boolean;
  /** Tokens the executor always adds to a task's own text (its instructions); counted against the context at routing. */
  promptOverheadTokens?: number;
};

export type ExecutorProbe = { installed: boolean; authenticated: boolean | null; detail?: string; checkedAt: string; source: string; model?: string; runtimeId?: string; workspaceVerified?: boolean; verificationTaskId?: string; verificationAt?: string; maxContextTokens?: number };

export type ExecutorRunContext = {
  images?:string[];
  task: AgentTask;
  workdir?: string;
  prompt: string;
  brief: string;
  env: Record<string, string>;
  signal: AbortSignal;
  timeoutMs: number;
  maxTurns: number;
  expectedModel?: string;
  /** D-17 top rung: run the executor's strongest model instead of its everyday one. */
  modelTier?: "top";
  /** D-28: the model and reasoning effort the owner chose; the adapter passes them as is and never substitutes another. */
  model?: string;
  effort?: string;
  /** D-28: the executor confirmed it took the work (its own session id): receipt, not completion. */
  onSession?: (sessionId: string, model?: string) => void;
  remainingSubscriptionRuns?: number;
  onToolCall?: (call: AgentToolCall) => Promise<void>;
  onModelCall?: (call: ModelCall) => Promise<void>;
  checkpoint?: (state: Record<string, unknown>) => Promise<void>;
  log: (line: string) => void;
  onPid: (pid: number) => void;
};

export type ExecutorOutcome = {
  ok: boolean;
  failureClass?: FailureClass;
  message: string;
  summary?: string;
  sessionId?: string;
  model?: string;
  usage?: Record<string, number>;
  resetsAt?: string;
  /** "model": resetsAt closes only this model; the executor's other models stay open. */
  quotaScope?: "model";
  quotaReport?: { usedPercent?: number; resetsAt?: string; exhausted?: boolean; source: string; detail?: string; windows?: Array<{ id: string; label: string; usedPercent: number; resetsAt?: string }> };
  artifactText?: string;
  provider?: string;
  waitForTaskIds?: string[];
  waitForResources?: string;
  budgetExhausted?: string;
  /**
   * Set only when the executor can prove the attempt touched nothing outside the workspace. A network-permitted task
   * without declared effects then fails normally instead of parking as unknown_outcome forever.
   */
  externalEffects?: "none";
  /** USD actually settled with ProviderSpendService by a paid cloud executor. */
  providerCostUsd?: number;
};

export interface ExecutorAdapter {
  readonly id: string;
  readonly label: string;
  readonly profile: ExecutorProfile;
  probe(force?: boolean): Promise<ExecutorProbe>;
  resourceRequest(task: AgentTask, probe?: ExecutorProbe): Pick<ResourceRequest, "class" | "runtimeId" | "modelId" | "cpuSlots" | "contextTokens" | "vramMiB" | "ramMiB">;
  run(context: ExecutorRunContext): Promise<ExecutorOutcome>;
  accepted?(task: AgentTask): Promise<void>;
}

/** Whether an agent's policy permits this executor: its own id, or any executor it is based on (permissionBase). */
export function executorPermitted(policy: Pick<AgentPolicy, "allowedExecutors">, adapter: Pick<ExecutorAdapter, "id" | "profile">): boolean {
  if (policy.allowedExecutors.includes(adapter.id)) return true;
  const base = adapter.profile.permissionBase;
  return (Array.isArray(base) ? base : base ? [base] : []).some(id => policy.allowedExecutors.includes(id));
}

/** Cloud executors may be used by every agent allowed to send work to a cloud subscription (design api-executors §2.2). */
export const CLOUD_PERMISSION_BASE = ["codex_cli", "claude_code"];

type AuthReader = (force?: boolean) => Promise<{ installed: boolean; loggedIn: boolean; subscription: boolean; reason?: string; checkedAt: string; version?: string }>;

export class CodexExecutor implements ExecutorAdapter {
  readonly id = "codex_cli";
  readonly label = "Codex CLI (подписка ChatGPT)";
  readonly profile: ExecutorProfile = { kinds: ["code_edit", "code_review", "analysis", "text"], editsFiles: true, shell: true, maxContextTokens: 200_000, quality: "high", pause: "none", costTier: "subscription", order: 1, web: true };

  constructor(private readonly deps: { auth: AuthReader; run?: typeof runCodexExec; model?: () => string | undefined; modelCatalog?: () => Promise<AdvancedModel[]>; refreshQuota?: () => Promise<void> }) {}

  async probe(force = false): Promise<ExecutorProbe> {
    const auth = await this.deps.auth(force);
    if (auth.subscription) await this.deps.refreshQuota?.();
    return { installed: auth.installed, authenticated: auth.installed ? auth.subscription : false, detail: auth.reason ?? (auth.version ? `codex-cli ${auth.version}` : undefined), checkedAt: auth.checkedAt, source: "codex login status" };
  }

  resourceRequest(task: AgentTask): ReturnType<ExecutorAdapter["resourceRequest"]> {
    // The model runs in the cloud; tools, tests and the CLI itself use this computer's CPU and disk.
    return { class: "light", cpuSlots: 1, ramMiB: 512, contextTokens: task.spec.requirements?.contextTokens };
  }

  async run(context: ExecutorRunContext): Promise<ExecutorOutcome> {
    const permissions = context.task.spec.permissions ?? {};
    const nativeToolWrites:Promise<void>[]=[];
    try {
      const configuredModel = this.deps.model?.();
      const automaticTier: AutomaticModelTier = context.modelTier === "top" || context.task.spec.requirements?.quality === "high" || context.task.ladder?.rung === "stronger" || context.task.ladder?.rung === "council" || context.task.ladder?.rung === "top" ? "strong" : "normal";
      const automaticModel = !context.model && !configuredModel && this.deps.modelCatalog
        ? selectAutomaticModel(await this.deps.modelCatalog().catch(() => []), automaticTier)?.id
        : undefined;
      // The attempt card already shows the actual model and the quota window; this says why the automatic one was picked.
      if (automaticModel) context.log(`[codex model] автоматический выбор: ${automaticModel} (${automaticTier === "strong" ? "сильная ступень" : "обычная работа"}${context.task.ladder?.rung ? `, ступень ${context.task.ladder.rung}` : ""})`);
      const result: CodexExecResult = await (this.deps.run ?? runCodexExec)({
        // D-28: an owner's choice wins; "default" is his explicit choice of the CLI default (no -m flag).
        model: context.model ? (context.model === "default" ? undefined : context.model) : context.modelTier === "top" ? process.env.AGENT_OPS_CODEX_TOP_MODEL?.trim() || configuredModel || automaticModel : configuredModel || automaticModel,
        effort: context.effort,
        images:context.images,
        prompt: context.prompt,
        systemPrompt: context.brief,
        timeoutMs: context.timeoutMs,
        signal: context.signal,
        agent: context.images?.length&&permissions.fileWrite===false&&permissions.shell==="none"?undefined:{ workdir: context.workdir!, network: permissions.network === true, readOnly: permissions.fileWrite === false, shell: permissions.shell !== "none",
          windowsSandbox: await codexWindowsSandboxMode(), extraEnv: context.env },
        onEvent: event => {
          if (event.type === "item") {
            context.log(`[codex ${event.itemType}] ${event.summary}`);
            if(event.itemType==="image_view"&&event.summary&&context.onToolCall)nativeToolWrites.push(Promise.resolve(context.onToolCall({id:randomUUID(),attempt:context.task.attempts.at(-1)?.n??1,at:new Date().toISOString(),tool:"view_image",effectKey:`native-image:${basename(event.summary)}`,arguments:{path:event.summary},ok:true,result:{completed:true,source:"Codex CLI item.completed"}})));
          }
          else if (event.type === "warning") context.log(`[codex warning] ${event.message}`);
          else if (event.type === "session") { context.log(`[codex session] ${event.sessionId}`); if (event.sessionId) context.onSession?.(event.sessionId); }
        }
      }, { onSpawn: context.onPid });
      await Promise.all(nativeToolWrites);
      const windows = [result.rateLimit?.primary, result.rateLimit?.secondary].filter(Boolean);
      const used = windows.length ? Math.max(...windows.map(window => window!.usedPercent)) : undefined;
      return {
        ok: true, message: "Codex завершил работу.", summary: result.text, sessionId: result.sessionId, model: result.model,
        usage: { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, reasoningTokens: result.usage.reasoningOutputTokens },
        ...(used !== undefined ? { quotaReport: { usedPercent: used, resetsAt: windows.find(window => window!.usedPercent === used)?.resetsAt, source: "codex session file", detail: result.rateLimit?.planType, windows: result.rateLimit ? codexQuotaWindows(result.rateLimit) : undefined } } : {})
      };
    } catch (error) {
      if (!(error instanceof CodexCliError)) return { ok: false, failureClass: "process", message: String(error instanceof Error ? error.message : error) };
      return { ok: false, failureClass: failureFromCli(error.code, error.message, error.retryable), message: error.message, resetsAt: error.details.resetsAt, sessionId: error.details.sessionId };
    }
  }
}

export const CLAUDE_TEST_TOOLS = [
  "Bash(node:*)", "Bash(npm test:*)", "Bash(npm run test:*)", "Bash(pnpm test:*)", "Bash(pnpm vitest:*)", "Bash(npx vitest:*)",
  "Bash(python -m pytest:*)", "Bash(pytest:*)", "Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)"
];

export function claudeAllowedTools(task: AgentTask): string[] {
  const permissions = task.spec.permissions ?? {};
  const tools = ["Read", "Glob", "Grep", "LS"];
  if (permissions.fileWrite !== false) tools.push("Edit", "MultiEdit", "Write");
  const shell = permissions.shell ?? "tests";
  if (shell === "workspace") tools.push("Bash");
  else if (shell === "tests") {
    tools.push(...CLAUDE_TEST_TOOLS);
    for (const check of task.spec.checks ?? []) {
      if (check.type === "command" && /^[\w.-]+$/.test(check.command)) tools.push(`Bash(${check.command}:*)`);
    }
  }
  // Network permission is the delegator's grant to use the web (18.11.2026: research tasks asked for cited
  // sources while every executor had web search switched off).
  if (permissions.network === true) tools.push("WebSearch", "WebFetch");
  return [...new Set(tools)];
}

/** Tools Claude Code may never use in a delegated task; web tools only without network permission. */
export function claudeDisallowedTools(task: AgentTask): string[] {
  return task.spec.permissions?.network === true ? ["Task"] : ["WebFetch", "WebSearch", "Task"];
}

/**
 * True when the session had no way to act outside its workspace: no shell grant (Claude Code denies other commands in
 * non-interactive mode), file tools confined to the working directory, web tools that only read (search, GET).
 * 19.11.2026: a crashed web-research session froze in unknown_outcome although it could not have touched anything.
 */
export function claudeSessionContained(task: AgentTask): boolean {
  return task.spec.permissions?.shell === "none" && !claudeAllowedTools(task).some(tool => tool.startsWith("Bash"));
}

export class ClaudeCodeExecutor implements ExecutorAdapter {
  readonly id = "claude_code";
  readonly label = "Claude Code (подписка Claude)";
  readonly profile: ExecutorProfile = { kinds: ["code_edit", "code_review", "analysis", "text"], editsFiles: true, shell: true, maxContextTokens: 200_000, quality: "high", pause: "none", costTier: "subscription", order: 2, web: true };

  constructor(private readonly deps: { auth: AuthReader; run?: typeof runClaudeCode; model?: () => string; refreshQuota?: () => Promise<void> }) {}

  async probe(force = false): Promise<ExecutorProbe> {
    const auth = await this.deps.auth(force);
    if (auth.subscription) await this.deps.refreshQuota?.();
    return { installed: auth.installed, authenticated: auth.installed ? auth.subscription : false, detail: auth.reason ?? (auth.version ? `claude ${auth.version}` : undefined), checkedAt: auth.checkedAt, source: "claude auth status" };
  }

  resourceRequest(task: AgentTask): ReturnType<ExecutorAdapter["resourceRequest"]> {
    return { class: "light", cpuSlots: 1, ramMiB: 512, contextTokens: task.spec.requirements?.contextTokens };
  }

  async run(context: ExecutorRunContext): Promise<ExecutorOutcome> {
    try {
      const result: ClaudeCodeResult = await (this.deps.run ?? runClaudeCode)({
        // D-28: an owner's choice wins and is never replaced by the everyday model.
        model: context.model ? context.model : context.modelTier === "top" ? process.env.AGENT_OPS_CLAUDE_TOP_MODEL?.trim() || "opus" : this.deps.model?.() ?? "sonnet",
        effort: context.effort,
        prompt: context.prompt,
        systemPrompt: context.brief,
        timeoutMs: context.timeoutMs,
        signal: context.signal,
        agent: { workdir: context.workdir!, allowedTools: claudeAllowedTools(context.task), disallowedTools: claudeDisallowedTools(context.task), maxTurns: context.maxTurns, extraEnv: context.env,
          settings: context.task.spec.foreman && context.env.SNARKROUTE_TASK_ID ? foremanHookSettings() : undefined },
        onEvent: event => {
          if (event.type === "tool") context.log(`[claude ${event.name}] ${event.summary}`);
          else if (event.type === "session") { context.log(`[claude session] ${event.sessionId} ${event.model}`); if (event.sessionId) context.onSession?.(event.sessionId, event.model); }
          else if (event.type === "rate_limit") context.log(`[claude rate_limit] ${event.info.status ?? ""} ${event.info.rateLimitType ?? ""} resets ${event.info.resetsAt ?? "?"}`);
        }
      }, { onSpawn: context.onPid });
      const limit = result.rateLimit;
      return {
        ok: true,
        message: result.maxTurnsReached
          ? `Claude Code исчерпал лимит ходов (${context.maxTurns}) и остановился между ходами; что успел сделать, проверит Приёмщик.`
          : "Claude Code завершил работу.",
        summary: result.text, sessionId: result.sessionId, model: result.model,
        usage: { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, turns: result.numTurns ?? 0 },
        ...(limit ? { quotaReport: { usedPercent: limit.utilization !== undefined ? Math.round(limit.utilization * (limit.utilization <= 1 ? 100 : 1)) : undefined, resetsAt: limit.resetsAt, exhausted: limit.status === "rejected", source: "claude rate_limit_event", detail: limit.rateLimitType,
          windows: [claudeEventWindow(limit.rateLimitType, limit.utilization, limit.resetsAt)].filter((window): window is NonNullable<typeof window> => Boolean(window)) } } : {})
      };
    } catch (error) {
      const contained = claudeSessionContained(context.task) ? { externalEffects: "none" as const } : {};
      if (!(error instanceof ClaudeCliError)) return { ok: false, failureClass: "process", message: String(error instanceof Error ? error.message : error), ...contained };
      return { ok: false, failureClass: failureFromCli(error.code, error.message, error.retryable), message: error.message, resetsAt: error.details.resetsAt, sessionId: error.details.sessionId, ...contained };
    }
  }
}

/** Shell patterns OpenCode may run under shell "tests": the same commands Claude Code gets (CLAUDE_TEST_TOOLS). */
export const OPENCODE_TEST_SHELL = ["node *", "npm test *", "npm run test *", "pnpm test *", "pnpm vitest *", "pnpm exec vitest *", "npx vitest *",
  "python -m pytest *", "pytest *", "git status *", "git diff *", "git log *"];

/**
 * OpenCode permission rules from the task contract (design api-executors §2.4), the counterpart of claudeAllowedTools.
 * The last matching rule wins, so the first rule denies everything and later ones open only what the contract grants.
 * external_directory, subagent, execute, browser, question and skill stay denied.
 */
export function openCodePermissions(task: AgentTask): OpenCodeRule[] {
  const permissions = task.spec.permissions ?? {};
  const rules: OpenCodeRule[] = [{ action: "*", resource: "*", effect: "deny" }];
  for (const action of ["read", "glob", "grep"]) rules.push({ action, resource: "*", effect: "allow" });
  rules.push({ action: "read", resource: "*.env", effect: "deny" }, { action: "read", resource: "*.env.*", effect: "deny" });
  if (permissions.fileWrite !== false) rules.push({ action: "edit", resource: "*", effect: "allow" }, { action: "edit", resource: "*.env", effect: "deny" }, { action: "edit", resource: "*.env.*", effect: "deny" });
  const shell = permissions.shell ?? "tests";
  if (shell === "workspace") rules.push({ action: "shell", resource: "*", effect: "allow" });
  else if (shell === "tests") {
    const patterns = new Set(OPENCODE_TEST_SHELL);
    for (const check of task.spec.checks ?? []) if (check.type === "command" && /^[\w.-]+$/.test(check.command)) patterns.add(`${check.command} *`);
    for (const resource of patterns) rules.push({ action: "shell", resource, effect: "allow" });
  }
  // websearch stays denied: OpenCode asks a person to approve each search, `opencode run` cannot answer, and the whole run
  // is cancelled (28.11–15.12.2026: 24 searches of 24, five tasks of Tove lost). A denied tool only returns an error.
  if (permissions.network === true) rules.push({ action: "webfetch", resource: "*", effect: "allow" });
  return rules;
}

export const OPENCODE_WEB_NOTE = "\n\nWeb: only webfetch works here, websearch is unavailable. Open known addresses directly; if the task cannot be done without a search engine, say so plainly instead of guessing.";
const OPENCODE_FREE_LIMIT_RECHECK_MS = 60 * 60_000;

function failureFromOpenCode(code: OpenCodeFailureCode): FailureClass {
  return ({ RATE_LIMITED: "rate_limited", FREE_LIMIT: "quota_exhausted", QUOTA: "quota_exhausted", AUTH: "auth", MODEL_UNAVAILABLE: "model_unavailable", CANCELLED: "cancelled", TIMEOUT: "timeout", CLI_NOT_INSTALLED: "model_unavailable", CLI_ERROR: "process" } as const)[code];
}

/**
 * OpenCode CLI with a free OpenCode Zen model (default DeepSeek V4.1 Flash Free). Free and limited; the free offer is
 * declared temporary, so quality is "normal": tasks that need "high" stay with the subscriptions.
 * Only free models: OpenCode Zen spending would bypass ProviderSpendService (D-17).
 */
export class OpenCodeExecutor implements ExecutorAdapter {
  readonly id = "opencode_cli";
  readonly label = "OpenCode CLI · бесплатная модель OpenCode Zen";
  readonly profile: ExecutorProfile = { kinds: ["code_edit", "code_review", "analysis", "text"], editsFiles: true, shell: true, maxContextTokens: 128_000, quality: "normal", pause: "none", costTier: "free", order: 3, web: true, permissionBase: CLOUD_PERMISSION_BASE, requiresWorkspace: true };
  private cached?: { at: number; probe: ExecutorProbe };

  constructor(private readonly deps: { model?: () => string; command?: () => OpenCodeCommand | undefined; version?: (command: OpenCodeCommand) => Promise<string | undefined>; run?: typeof runOpenCode; env?: () => NodeJS.ProcessEnv } = {}) {}

  private model(): string { return this.deps.model?.() || OPENCODE_DEFAULT_MODEL; }

  async probe(force = false): Promise<ExecutorProbe> {
    if (!force && this.cached && Date.now() - this.cached.at < 5 * 60_000) return this.cached.probe;
    const checkedAt = new Date().toISOString(), model = this.model(), env = this.deps.env?.() ?? process.env;
    const command = this.deps.command ? this.deps.command() : resolveOpenCodeCommand(env);
    const version = command ? await (this.deps.version ?? openCodeVersion)(command) : undefined;
    let probe: ExecutorProbe;
    if (!command || !version) probe = { installed: false, authenticated: false, checkedAt, source: "opencode --version", model, detail: `OpenCode CLI не установлена${command ? ` (${command.source} не запускается)` : ""}. Установка (официальный пакет anomalyco/opencode): ${OPENCODE_INSTALL_COMMAND}` };
    else if (!isFreeOpenCodeModel(model)) probe = { installed: true, authenticated: false, checkedAt, source: "opencode --version", model, detail: `${model}: исполнитель берёт только бесплатные модели OpenCode Zen (opencode/*-free); платный расход OpenCode не проходит через недельные лимиты провайдеров (D-17).` };
    else if (["1", "true"].includes(String(env.OPENCODE_DISABLE_FREE_MODELS ?? "").toLowerCase())) probe = { installed: true, authenticated: false, checkedAt, source: "OPENCODE_DISABLE_FREE_MODELS", model, detail: "Бесплатные модели OpenCode выключены переменной OPENCODE_DISABLE_FREE_MODELS." };
    else probe = { installed: true, authenticated: true, checkedAt, source: "opencode --version", model, maxContextTokens: this.profile.maxContextTokens, detail: `${/^opencode/i.test(version) ? version : `opencode ${version}`} (${command.source}); ${model} — бесплатная модель OpenCode Zen, вход не нужен; лимиты провайдера, бесплатность временная` };
    // Only a working CLI is cached: on 20.11.2026 a version check during the server's cold start failed and the
    // negative result held a waiting task for minutes after the CLI answered.
    this.cached = probe.installed && probe.authenticated ? { at: Date.now(), probe } : undefined;
    return probe;
  }

  resourceRequest(task: AgentTask): ReturnType<ExecutorAdapter["resourceRequest"]> {
    return { class: "light", cpuSlots: 1, ramMiB: 512, contextTokens: task.spec.requirements?.contextTokens };
  }

  async run(context: ExecutorRunContext): Promise<ExecutorOutcome> {
    const model = this.model();
    // No shell: file tools stay inside the workspace (external directories are denied) and web tools only read.
    const contained = context.task.spec.permissions?.shell === "none" ? { externalEffects: "none" as const } : {};
    if (!isFreeOpenCodeModel(model)) return { ok: false, failureClass: "model_unavailable", message: `${model} не бесплатная модель OpenCode; исполнитель её не берёт.`, ...contained };
    if (!context.workdir) return { ok: false, failureClass: "process", message: "OpenCode работает только в рабочей папке задачи (workspace).", ...contained };
    const attempt = context.task.attempts.at(-1)?.n ?? 1, writes: Promise<void>[] = [];
    try {
      const result = await (this.deps.run ?? runOpenCode)({
        workdir: context.workdir, model, title: `SnarkRoute ${context.task.id}`, rules: openCodePermissions(context.task), extraEnv: context.env,
        prompt: `${context.brief.trim() ? `${context.brief.trim()}\n\n---\n\n` : ""}${context.prompt}${context.task.spec.permissions?.network === true ? OPENCODE_WEB_NOTE : ""}`,
        timeoutMs: context.timeoutMs, signal: context.signal,
        onEvent: event => {
          if (event.type === "tool") {
            context.log(`[opencode ${event.tool}] ${event.status}${event.error ? ` ${event.error}` : ""}`);
            if (context.onToolCall) writes.push(context.onToolCall({ id: randomUUID(), attempt, at: new Date().toISOString(), tool: `opencode.${event.tool}`, arguments: { input: event.input },
              ok: event.status === "completed", result: { status: event.status, output: event.output, error: event.error, source: "opencode run --format json" } }).catch(() => undefined));
          } else if (event.type === "retry") context.log(`[opencode retry] ${event.message}`);
          else if (event.type === "session") context.log(`[opencode session] ${event.sessionId}`);
        }
      }, { onSpawn: context.onPid, env: this.deps.env?.() });
      await Promise.all(writes);
      if (!result.text) return { ok: false, failureClass: "process", message: "OpenCode завершился без итогового текста.", sessionId: result.sessionId, model, provider: "opencode", ...contained };
      return { ok: true, message: "OpenCode завершил работу.", summary: result.text, sessionId: result.sessionId, model, provider: "opencode",
        usage: { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, steps: result.usage.steps }, ...contained };
    } catch (error) {
      await Promise.all(writes);
      if (!(error instanceof OpenCodeCliError)) return { ok: false, failureClass: "process", message: String(error instanceof Error ? error.message : error), model, provider: "opencode", ...contained };
      // The free limit names no reset time (OpenCode answers 429 "try again later" without retry-after): the quota ledger
      // rechecks in an hour instead of every 15 minutes, and says the reset is unknown.
      if (error.code === "FREE_LIMIT") return { ok: false, failureClass: "quota_exhausted", resetsAt: new Date(Date.now() + OPENCODE_FREE_LIMIT_RECHECK_MS).toISOString(), message: `Бесплатный лимит OpenCode Zen исчерпан; время сброса OpenCode не сообщает, повторная проверка через час. ${error.message}`.slice(0, 1000), sessionId: error.details.sessionId, model, provider: "opencode", ...contained };
      return { ok: false, failureClass: failureFromOpenCode(error.code), message: error.message, sessionId: error.details.sessionId, model, provider: "opencode", ...contained };
    }
  }
}

/** «Access resets at {time}.» from Qoder's limit message, when the time parses; otherwise undefined. */
export function qoderResetsAt(message: string, now = Date.now()): string | undefined {
  const match = /resets? at\s+([^.\n]+?)(?:\.|$)/i.exec(message);
  const at = match ? Date.parse(match[1].trim()) : NaN;
  return Number.isFinite(at) && at > now ? new Date(at).toISOString() : undefined;
}
const QODER_LIMIT_RECHECK_MS = 60 * 60_000;

/**
 * Qoder's tools from the task contract (checked live 24.11.2026 against the run's init event). Qoder 1.1.94 has no
 * WebFetch/WebSearch, and by default offers Agent, ImageGen/VideoGen (spend credits), Cron…, Workflow and MCP calls;
 * --tools keeps only reading, editing (fileWrite) and Bash (shell), and Bash is limited to the same rules as Claude Code.
 */
export function qoderTools(task: AgentTask): { tools: string[]; allowed: string[]; disallowed: string[] } {
  const claude = claudeAllowedTools(task);
  const tools = ["Read", "Glob", "Grep", ...(claude.includes("Edit") ? ["Edit", "Write"] : []), ...(claude.some(tool => tool.startsWith("Bash")) ? ["Bash"] : [])];
  const allowed = claude.filter(tool => tools.includes(tool.replace(/\(.*$/, "")));
  return { tools, allowed, disallowed: ["mcp_call", "mcp_get", "mcp_list", "Agent"] };
}

/**
 * Qoder CLI (21.11.2026, owner: «Да, подключай») — the second free cloud executor after OpenCode, on the owner's own Qoder
 * account (trial, then the free plan's daily and monthly limits). The same tool rules as Claude Code (Qoder accepts
 * Read/Edit/Bash(…)/WebFetch rules); a run without shell provably touched nothing outside the workspace.
 */
export class QoderExecutor implements ExecutorAdapter {
  readonly id = "qoder_cli";
  readonly label = "Qoder CLI · бесплатный план владельца";
  // No web: Qoder 1.1.94 offers no WebFetch/WebSearch tool (live init event, 24.11.2026).
  readonly profile: ExecutorProfile = { kinds: ["code_edit", "code_review", "analysis", "text"], editsFiles: true, shell: true, maxContextTokens: 128_000, quality: "normal", pause: "none", costTier: "free", order: 4, web: false, permissionBase: CLOUD_PERMISSION_BASE };
  private cached?: { at: number; probe: ExecutorProbe };

  constructor(private readonly deps: { model?: () => string | undefined; command?: () => QoderCommand | undefined; status?: typeof qoderStatus; run?: typeof runQoder; env?: () => NodeJS.ProcessEnv } = {}) {}

  async probe(force = false): Promise<ExecutorProbe> {
    if (!force && this.cached && Date.now() - this.cached.at < 5 * 60_000) return this.cached.probe;
    const checkedAt = new Date().toISOString(), env = this.deps.env?.() ?? process.env;
    const command = this.deps.command ? this.deps.command() : resolveQoderCommand(env);
    const status = command ? await (this.deps.status ?? qoderStatus)(command) : undefined;
    const model = this.deps.model?.() || undefined;
    const probe: ExecutorProbe = !command || !status
      ? { installed: false, authenticated: false, checkedAt, source: "qodercli status -o json", model, detail: `Qoder CLI не установлена${command ? ` (${command.source} не отвечает)` : ""}. Установка (официальный пакет qoder.com): ${QODER_INSTALL_COMMAND}` }
      : !status.loggedIn
        ? { installed: true, authenticated: false, checkedAt, source: "qodercli status -o json", model, detail: `qodercli ${status.version ?? "?"} обнаружена, входа нет. Входит владелец сам: \`${QODER_LOGIN_COMMAND}\` в терминале (откроется браузер).` }
        : { installed: true, authenticated: true, checkedAt, source: "qodercli status -o json", model, maxContextTokens: this.profile.maxContextTokens, detail: `qodercli ${status.version ?? "?"} (${command.source}); вход выполнен; бесплатный план Qoder с дневными и месячными лимитами` };
    // Only a working, signed-in CLI is cached: a login done a minute ago must be seen at the next probe.
    this.cached = probe.installed && probe.authenticated ? { at: Date.now(), probe } : undefined;
    return probe;
  }

  resourceRequest(task: AgentTask): ReturnType<ExecutorAdapter["resourceRequest"]> {
    return { class: "light", cpuSlots: 1, ramMiB: 512, contextTokens: task.spec.requirements?.contextTokens };
  }

  async run(context: ExecutorRunContext): Promise<ExecutorOutcome> {
    const contained = claudeSessionContained(context.task) ? { externalEffects: "none" as const } : {};
    if (!context.workdir) return { ok: false, failureClass: "process", message: "Qoder работает только в рабочей папке задачи (workspace).", ...contained };
    const attempt = context.task.attempts.at(-1)?.n ?? 1, writes: Promise<void>[] = [], model = this.deps.model?.() || undefined;
    try {
      const result = await (this.deps.run ?? runQoder)({
        workdir: context.workdir, model, ...(({ tools, allowed, disallowed }) => ({ tools, allowedTools: allowed, disallowedTools: disallowed }))(qoderTools(context.task)), extraEnv: context.env,
        prompt: context.brief.trim() ? `${context.brief.trim()}\n\n---\n\n${context.prompt}` : context.prompt, timeoutMs: context.timeoutMs, signal: context.signal,
        onEvent: event => {
          if (event.type === "tool") {
            context.log(`[qoder ${event.tool}]`);
            if (context.onToolCall) writes.push(context.onToolCall({ id: randomUUID(), attempt, at: new Date().toISOString(), tool: `qoder.${event.tool}`, arguments: { input: event.input }, ok: true, result: { source: "qodercli stream-json tool_use" } }).catch(() => undefined));
          } else if (event.type === "session") context.log(`[qoder session] ${event.sessionId}`);
        }
      }, { onSpawn: context.onPid, env: this.deps.env?.() });
      await Promise.all(writes);
      if (!result.text) return { ok: false, failureClass: "process", message: "Qoder завершился без итогового текста.", sessionId: result.sessionId, model, provider: "qoder", ...contained };
      return { ok: true, message: `Qoder завершил работу${result.credits ? ` (кредитов: ${result.credits})` : ""}.`, summary: result.text, sessionId: result.sessionId, model, provider: "qoder",
        usage: { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, turns: result.turns, credits: result.credits }, ...contained };
    } catch (error) {
      await Promise.all(writes);
      if (!(error instanceof QoderCliError)) return { ok: false, failureClass: "process", message: String(error instanceof Error ? error.message : error), model, provider: "qoder", ...contained };
      if (error.code === "QUOTA") {
        // Qoder may name the reset («Access resets at {time}.»); without it the ledger rechecks in an hour and says so.
        const resetsAt = qoderResetsAt(error.message);
        return { ok: false, failureClass: "quota_exhausted", resetsAt: resetsAt ?? new Date(Date.now() + QODER_LIMIT_RECHECK_MS).toISOString(),
          message: `Лимит Qoder исчерпан${resetsAt ? ` до ${resetsAt}` : "; время сброса Qoder не сообщил, повторная проверка через час"}. ${error.message}`.slice(0, 1000), sessionId: error.details.sessionId, model, provider: "qoder", ...contained };
      }
      const failureClass: FailureClass = ({ NOT_LOGGED_IN: "auth", RATE_LIMITED: "rate_limited", MODEL_UNAVAILABLE: "model_unavailable", CANCELLED: "cancelled", TIMEOUT: "timeout", CLI_NOT_INSTALLED: "model_unavailable", CLI_ERROR: "process", QUOTA: "quota_exhausted" } as const)[error.code];
      return { ok: false, failureClass, message: error.message, sessionId: error.details.sessionId, model, provider: "qoder", ...contained };
    }
  }
}

export type LocalTextModel = { provider: string; providerModelId: string; displayName: string; runtimeId: string; contextTokens: number };

/** A local text model through SnarkRoute's own route executor: answers, summaries, analysis; it cannot edit files. */
export class LocalRouteExecutor implements ExecutorAdapter {
  readonly id = "local_route";
  readonly label = "Локальный маршрут SnarkRoute (ai.text)";
  readonly profile: ExecutorProfile = { kinds: ["text", "analysis"], editsFiles: false, shell: false, maxContextTokens: 8192, quality: "normal", pause: "stage_boundary", costTier: "local", order: 0 };

  constructor(private readonly deps: {
    pickModel: (prompt: string) => Promise<LocalTextModel | undefined>;
    runText: (model: LocalTextModel, prompt: string, signal: AbortSignal) => Promise<{ ok: boolean; text?: string; error?: string; usage?: Record<string, number> }>;
  }) {}

  async probe(): Promise<ExecutorProbe> {
    const model = await this.deps.pickModel("probe").catch(() => undefined);
    return { installed: Boolean(model), authenticated: null, checkedAt: new Date().toISOString(), source: "model catalog + semantic routing",
      detail: model ? `${model.displayName} (${model.provider}, ${model.runtimeId})` : "Нет доступной локальной текстовой модели в каталоге.", model: model?.providerModelId, runtimeId: model?.runtimeId };
  }

  resourceRequest(task: AgentTask, probe?: ExecutorProbe): ReturnType<ExecutorAdapter["resourceRequest"]> {
    return { class: "heavy", runtimeId: probe?.runtimeId ?? "ollama", modelId: probe?.model, contextTokens: task.spec.requirements?.contextTokens, cpuSlots: 2 };
  }

  async run(context: ExecutorRunContext): Promise<ExecutorOutcome> {
    const model = await this.deps.pickModel(context.prompt);
    if (!model) return { ok: false, failureClass: "model_unavailable", message: "Локальная текстовая модель недоступна." };
    if (context.expectedModel && model.providerModelId !== context.expectedModel) return { ok: false, failureClass: "model_unavailable", message: "Кандидат модели изменился после выдачи ресурса; требуется новый выбор и резерв." };
    context.log(`[local] ${model.displayName} via ${model.provider}`);
    const result = await this.deps.runText(model, `${context.brief}\n\n---\n\n${context.prompt}`, context.signal);
    if (context.signal.aborted) return { ok: false, failureClass: "cancelled", message: "Отменено." };
    if (!result.ok || !result.text?.trim()) return { ok: false, failureClass: "process", message: result.error ?? "Локальная модель не вернула текст." };
    return { ok: true, message: "Локальная модель ответила.", summary: result.text, model: model.providerModelId, usage: result.usage, artifactText: result.text };
  }
}

export function failureFromCli(code: string, message: string, retryable: boolean): FailureClass {
  if (code === "SUBSCRIPTION_LIMIT_REACHED") return /\b429\b|too many requests|rate.?limit/i.test(message) && !/usage limit|limit reached|исчерпан/i.test(message) ? "rate_limited" : "quota_exhausted";
  if (code === "NOT_LOGGED_IN" || code === "NOT_SUBSCRIPTION") return "auth";
  if (code === "MODEL_UNAVAILABLE") return "model_unavailable";
  if (code === "CANCELLED") return "cancelled";
  if (code === "TIMEOUT") return "timeout";
  if (code === "CLI_ERROR" && retryable) return "network";
  return "process";
}
