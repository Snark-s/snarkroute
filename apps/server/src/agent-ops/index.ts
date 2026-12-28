import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { AgentRegistry, agentBrief, type AgentRecord } from "./agents";
import { ActivityMonitor, assessOwnerActivity, type AppRule, type OwnerActivity, programsOfRuntime } from "./activity";
import { IdleModels, type IdleModelRelease } from "./idle-models";
import { listBridgePending, type BridgePending } from "../services/snarkbridge-policy";
import { CallerAttribution } from "./caller-process";
import { CapabilityCatalog, type ToolGroup } from "./catalog";
import { createStatusProbe } from "../services/status-probe-cache";
import { registerTesseractRuntime, tesseractService } from "../services/tesseract-local";
import { COMPUTER_PROFILES, defaultComputerModeState, effectiveComputerMode, computeProfiles, validateScheduleRule, type ComputerProfileId, type ProfileSettings, type ComputerModeState, type ManualMode, type ModeLimits, type ScheduleRule } from "./computer-mode";
import { currentOpsContext, opsContext } from "./context";
import { GoldfishReviewService } from "./goldfish";
import { WorkshopScheduler, type ScheduleSource } from "./schedules";
import { pollAgentWallReplies } from "./agentwall-watch";
import { registerOwnerNightJobs } from "./owner-night-jobs";
import { OwnerMailDigest } from "../owner-mail/digest";
import { MoneyEnvelopeService } from "./money";
import { WorkshopKnowledge, knowledgeHintText, lessonFromAcceptedTask } from "./knowledge";
import { repoRoot } from "../server-paths";
import { ClaudeCodeExecutor, CodexExecutor, LocalRouteExecutor, OpenCodeExecutor, QoderExecutor, type ExecutorAdapter, type LocalTextModel } from "./executors";
import { ApiAgentExecutor } from "./api-executor";
import { freeModelHealth } from "./free-model-health";
import { JabberwockExecutor } from "./jabberwock-executor";
import { ChatgptShiftExecutor } from "./chatgpt-shift";
import { SnarkComputeExecutor, PortableCpuLocalExecutor } from "./snarkcompute-executor";
import { localWorkspaceProofs } from "./local-workspace-proof";
import { routingPreference } from "./router";
import { agentOpsDataDirectory, sharedQuotaLedgerReady } from "./ledger-instance";
import { LockManager } from "./locks";
import { defaultCpuCount, ResourceDispatcher, type Decision, type Lease, type ResourceRequest, type RuntimeAdmissionCheck, type Telemetry } from "./resources";
import { AgentOpsStore } from "./store";
import { GoalService } from "./goals";
import { GoalDriver, STEP_CONTRACT_FIXED_AT, codeStageTask, ownerQuestionFromAnswer } from "./goal-driver";
import { ApiReviewerExecutor, reviewCostUsd, type ApiReviewerModel, type ApiTextCall } from "./api-reviewer";
import { ProviderPrices } from "./provider-prices";
import { openRouterPricingCachePath, polzaPricingCachePath } from "../server-paths";

const providerPrices = new ProviderPrices({ openrouter: openRouterPricingCachePath, polza: polzaPricingCachePath });
import { AgentMail } from "./mail";
import { factorySource, personaSource, toveSource, WorkRegistry } from "./registry";
import { factorySaved, localSources, toveSaved } from "./local-sources";
import { localServiceHome, localServicePort } from "../services/local-service-endpoints";
import { readFactoryMetric } from "../services/factory-metric";
import { SecretaryService } from "../secretary/service";
import type { DiscussionInbox } from "../secretary/discussions";
import { SecretaryTelegram } from "../secretary/telegram";
import { GRANT_SCOPE_LABELS, OwnerGrantService, parseOwnerReply, type OwnerGrantView } from "./owner-grants";

const moscowTime = (iso: string) => new Date(iso).toLocaleString("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
import { AgentTaskService } from "./tasks";
import { IntegrationService } from "./integration";
import { AutoIntegration } from "./auto-integration";
import { launchSource } from "../services/workshop-version";
import { AdvancedDispatch, codexTransport } from "./advanced-transports";
import { FreehandExecutor } from "./freehand-executor";
import { geminiFreeExecutor } from "./gemini-free-executor";
import { CouncilService, estimateTextCostUsd, type AdvisorModel } from "./ladder";
import { ProviderSpendService } from "./provider-spend";
import { modelFamily } from "./goldfish";
import { CatalogAcceptanceReviewer } from "./acceptor-reviewer";
import { AcceptanceJudge } from "./acceptance-judge";
import type { QuotaLedger } from "./quota-ledger";
import { processAlive } from "./workspace";
import { BuzhaTools, buzhaObserverFile, buzhaTelegramPaused } from "../buzha/tools";
import { BUZHA_FREE_CONTEXT, BuzhaExecutor, type BuzhaTextResult, type BuzhaTier } from "../buzha/executor";
import { BuzhaAgentService } from "../buzha/service";
import { buzhaMemory } from "../buzha/memory";
import { chooseBuzhaSubscription } from "../buzha/models";
import { BuzhaCommunications } from "../buzha/communications";
import { BUZHA_BROWSER_LOCK, type InboxObservation } from "../buzha/channel-tools";
import type { AgentIdentity, ComputerMode } from "./types";

/**
 * Agent operations: capability catalog, executor routing, quota ledger,
 * resource dispatcher, computer modes and the durable delegation queue, wired
 * once per server process.
 */

export type AgentOps = Awaited<ReturnType<typeof createAgentOps>>;

export type AgentOpsStartup = { state: "loading" | "ready" | "failed"; startedAt: string; finishedAt?: string; stages: Record<string, number>; error?: string };
let startup: AgentOpsStartup | undefined;
let startupStages: Record<string, number> | undefined;

export function agentOpsStartup(): AgentOpsStartup | undefined { return startup; }
export const SLOW_STAGE_MS = 5000;
const startupSlow = (boot: AgentOpsStartup) => Object.values(boot.stages).some(ms => ms > SLOW_STAGE_MS);
/** One line of the server log per start: what the dispatcher spent its time on. */
export function startupLine(boot: AgentOpsStartup): string {
  const total = Date.parse(boot.finishedAt ?? "") - Date.parse(boot.startedAt), slow = Object.entries(boot.stages).filter(([, ms]) => ms > SLOW_STAGE_MS).map(([name]) => name);
  return `[agent-ops] dispatcher ${boot.state} in ${total} ms: ${Object.entries(boot.stages).map(([name, ms]) => `${name}=${Math.round(ms)}ms`).join(" ")}${slow.length ? ` WARNING slow: ${slow.join(", ")}` : ""}${boot.error ? ` ERROR ${boot.error}` : ""}`;
}

type TextRunner = (model: LocalTextModel, prompt: string, signal: AbortSignal, options?: { title?: string; maxTokens?: number; allowPaid?: boolean }) => Promise<BuzhaTextResult & { costUsd?: number }>;
let textRunner: TextRunner | undefined;

/** The route executor lives in the Fastify app; the local executor reaches it through this hook. */
export function setAgentOpsTextRunner(runner: TextRunner): void { textRunner = runner; }

/** SnarkRoute's own runtime processes: their load is our leased work, not the owner's. */
const OWN_PROCESS_NAMES = ["ollama", "ollama app", "ollama_llama_server", "llama-server", "sd-server", "codex", "claude"];

export async function createAgentOps(options: { directory?: string; apiUrl?: string; adapters?: ExecutorAdapter[]; secretaryInbox?: DiscussionInbox; tickMs?: number; automaticTaskProcessing?: false; telemetry?: () => Promise<Telemetry>; workspaceRoots?: string[]; ledger?: QuotaLedger; activity?: ActivityMonitor; runtimeAdmission?: RuntimeAdmissionCheck; bridgePending?: () => BridgePending[];
  /** Controlled runs only: the model lists and the reviewer of injected adapters, so that no real CLI is asked. */
  transports?: import("./advanced-executors").AdvancedTransport[]; reviewer?: import("./acceptor-reviewer").AcceptanceReviewer } = {}) {
  if (options.automaticTaskProcessing === false && !options.adapters) {
    throw new Error("Disabling task processing requires explicitly supplied adapters.");
  }
  const directory = options.directory ?? agentOpsDataDirectory();
  const stages: Record<string, number> = {};
  startupStages = stages;
  const stage = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
    const started = performance.now();
    try { return await work(); } finally { stages[name] = Math.round((performance.now() - started) * 100) / 100; }
  };
  const store = new AgentOpsStore(directory);
  const runtimeVersion:{pid:number;startedAt:string;node:string;gitRevision?:string;branch?:string;dirtySourceFiles:string[];source:string}={pid:process.pid,startedAt:new Date().toISOString(),node:process.version,dirtySourceFiles:[],source:"captured at agent-ops initialization"};
  if(!options.adapters) try {
    const git=(args:string[])=>execFileSync("git",args,{cwd:process.cwd(),encoding:"utf8",timeout:5000,windowsHide:true}).trim();
    runtimeVersion.gitRevision=git(["rev-parse","HEAD"]);runtimeVersion.branch=git(["branch","--show-current"]);
    runtimeVersion.dirtySourceFiles=git(["diff","--name-only","--","src","apps/server/src"]).split(/\r?\n/).filter(Boolean).slice(0,50);
  }catch{/* Git metadata unavailable does not imply another loaded revision. */}
  registerTesseractRuntime();
  const supervisor = await import("../services/local-runtime-supervisor");
  const registryModule = await import("../services/local-runtime-registry");

  let modeState: ComputerModeState = { ...defaultComputerModeState(), ...await store.readState<Partial<ComputerModeState>>("computer-mode", {}) };
  modeState.limits = { ...defaultComputerModeState().limits, ...modeState.limits };
  if (!modeState.ownerAppsCustomized) modeState.ownerApps = defaultComputerModeState().ownerApps;
  // Build each change on the last successful write. A failed save must never
  // change admission or leak through the next concurrent owner request.
  let modeWrites = Promise.resolve();
  function updateMode(edit: (draft: ComputerModeState) => void): Promise<void> {
    const write = modeWrites.then(async () => {
      const draft = structuredClone(modeState);
      edit(draft);
      await store.writeState("computer-mode", draft);
      modeState = draft;
      taskService.kick();
    });
    modeWrites = write.catch(() => undefined);
    return write;
  }
  const mode = async () => effectiveComputerMode(modeState);

  const readTelemetry = async (readGpu = supervisor.readGpuTelemetry): Promise<Telemetry> => {
    const gpu = await readGpu();
    const total = Math.round(totalmem() / 1024 ** 2), free = Math.round(freemem() / 1024 ** 2);
    return { ...(gpu ? { gpu } : {}), memory: { totalMiB: total, usedMiB: total - free, freeMiB: free }, cpuCount: defaultCpuCount(), capturedAt: new Date().toISOString() };
  };
  const telemetry = options.telemetry ?? readTelemetry;
  const statusTelemetry = options.telemetry ?? (() => readTelemetry(supervisor.readGpuDisplayTelemetry));

  // Processes SnarkRoute started for agents: tokenless requests from their trees are still that agent's work.
  const appPids = new Map<number, string>();
  const refreshAppPids = async () => {
    const apps = await import("../services/autonomous-apps");
    for (const id of ["tove", "factory", "buzha"] as const) {
      const status = await apps.readAutonomousAppStatus(id).catch(() => undefined);
      for (const [pid, agent] of appPids) if (agent === `app:${id}`) appPids.delete(pid);
      if (status?.pid) appPids.set(status.pid, `app:${id}`);
    }
  };
  if (!options.adapters) void refreshAppPids();
  const appPidTimer = options.adapters ? undefined : setInterval(() => void refreshAppPids(), 60_000);
  appPidTimer?.unref?.();
  const callers = new CallerAttribution({ agentRoots: () => {
    const roots = new Map<number, string>([...appPids, ...agentProcesses]);
    for (const task of tasks?.list({ states: ["running", "unknown_outcome"], limit: 200 }) ?? []) {
      const pid = task.attempts.at(-1)?.pid;
      if (pid) roots.set(pid, `task:${task.id}`);
    }
    return roots;
  } });

  const activityMonitor = options.activity ?? new ActivityMonitor();
  // What a running attempt really takes: the same sample, summed over the process it started and all its children.
  // Declared before the first sample: it can arrive while the rest of the service is still being built.
  let idleModels: IdleModels | undefined;
  activityMonitor.onSample = sample => { tasks?.recordLoad(sample); if (idleModels) void ownerActivity({ heavyLeaseActive: true }).then(now => idleModels?.check(now, activityMonitor.recent())).catch(() => undefined); };
  activityMonitor.start();
  const ownerActivity = async (context: { heavyLeaseActive: boolean; runtimeId?: string }): Promise<OwnerActivity> =>
    assessOwnerActivity(activityMonitor.recent(), { ownerApps: modeState.ownerApps, appRules: modeState.appRules, ownProcessNames: [...OWN_PROCESS_NAMES, ...programsOfRuntime(context.runtimeId)], heavyLeaseActive: context.heavyLeaseActive });

  const inlineHolders = new Set<string>();
  let tasks: AgentTaskService | undefined;
  let ownerQuestionSink: ((task: import("./types").AgentTask) => void) | undefined;
  const dispatcher = new ResourceDispatcher({
    telemetry,
    mode,
    ownerActivity,
    runtimeAdmission: options.runtimeAdmission ?? (async (runtimeId, modelId) => (await supervisor.admissionForLocalRuntime(runtimeId, "workload", modelId)).decision),
    declaredVramMiB: runtimeId => registryModule.getRegisteredLocalRuntime(runtimeId)?.recommendedFreeVramMiB,
    declaredRamMiB: runtimeId => registryModule.getRegisteredLocalRuntime(runtimeId)?.recommendedRamMiB,
    runtimeProfileRevision: runtimeId => registryModule.getRegisteredLocalRuntime(runtimeId)?.resourceProfileRevision,
    guardedRamBudget: runtimeId => registryModule.getRegisteredLocalRuntime(runtimeId)?.guardedRamBudget === true,
    stillActive: async lease => {
      if (lease.holder.startsWith("inline:")) {
        if (inlineHolders.has(lease.holder)) return true;
        // After a restart an inline lease is only kept while its runtime still reports work.
        const snapshot = supervisor.recentLocalRuntimeSnapshot(10_000) ?? await supervisor.readLocalRuntimeSnapshot().catch(() => undefined);
        return Boolean(snapshot?.runtimes.find(runtime => runtime.id === lease.runtimeId)?.busy);
      }
      if (lease.holder.startsWith("agent-lease:")) return false;
      if (tasks?.hasUnconfirmedLeaseHolder(lease.holder)) return true;
      const task = tasks?.get(lease.holder);
      const review = task?.reviewRuns?.find(run => !run.endedAt && run.leaseId === lease.id);
      if (review?.pid) return processAlive(review.pid, review.pidImage);
      if (review && lease.runtimeId) { const snapshot = supervisor.recentLocalRuntimeSnapshot(10000) ?? await supervisor.readLocalRuntimeSnapshot().catch(() => undefined); return Boolean(snapshot?.runtimes.find(runtime => runtime.id === lease.runtimeId)?.busy); }
      return Boolean(task && (task.state === "running" || task.state === "unknown_outcome"));
    },
    persist: state => store.writeState("leases", state)
  });
  await stage("dispatcher.restore", async () => dispatcher.restore(await store.readState("leases", {})));

  const releasedModels = (await store.readState<{ releases?: IdleModelRelease[] }>("idle-models", {})).releases ?? [];
  // Test queues have no real runtimes and never unload anything.
  if (!options.adapters) idleModels = new IdleModels({
    enabled: () => modeState.releaseIdleModels !== false,
    runtimes: async () => (await supervisor.readLocalRuntimeSnapshot()).runtimes, unload: async id => id === "ollama" ? (await import("../services/ollama-local")).releaseOllamaModels() : supervisor.stopLocalRuntime(id),
    loadsOnDemand: id => id === "ollama" || Boolean(registryModule.localRuntimeController(id)?.canStartModel),
    leases: () => dispatcher.list(), lastUsedAt: id => { const last = dispatcher.recentEvents().find(event => event.lease.runtimeId === id); return last ? Date.parse(last.at) : undefined; },
    ownProcesses: OWN_PROCESS_NAMES.filter(name => !["codex", "claude"].includes(name)), save: releases => store.writeState("idle-models", { releases })
  }, releasedModels);

  const ledger = options.ledger ?? await stage("quotaLedger.ready", () => sharedQuotaLedgerReady());
  for (const id of ["buzha_codex", "buzha_claude"]) ledger.correctTaskBudgetFailure(id);
  const subscriptions = await stage("subscriptions.import", () => Promise.all([import("../services/claude-subscription"), import("../services/chatgpt-subscription")]));
  ledger.registerExternalActivity("claude_code", () => subscriptions[0].claudeSubscription().activeTurns);
  ledger.registerExternalActivity("codex_cli", () => subscriptions[1].chatGptSubscription().activeTurns);

  const locks = new LockManager({ persist: state => store.writeState("locks", state) });
  await stage("locks.restore", async () => locks.restore(await store.readState("locks", {})));

  const registry = new AgentRegistry(options.workspaceRoots ?? defaultWorkspaceRoots(directory), { secret: tokenSecret(directory), persist: records => store.writeState("agents", { records }) });
  registry.restore({ records: (await store.readState<{ records?: AgentRecord[] }>("agents", {})).records, policies: await store.readState("policies", {}) });

  const workspaceProofs = localWorkspaceProofs(store);
  const adapters: ExecutorAdapter[] = options.adapters ?? [
    new LocalRouteExecutor({ pickModel: pickLocalTextModel, runText: (model, prompt, signal) => textRunner ? textRunner(model, prompt, signal) : Promise.resolve({ ok: false, error: "Исполнитель маршрутов ещё не подключён." }) }),
    new CodexExecutor({ auth: force => subscriptions[1].chatGptSubscription().auth(force), refreshQuota: () => subscriptions[1].chatGptSubscription().refreshQuota(), model: () => process.env.AGENT_OPS_CODEX_MODEL?.trim() || undefined,
      modelCatalog: () => codexTransport().models() }),
    new ClaudeCodeExecutor({ auth: force => subscriptions[0].claudeSubscription().auth(force), refreshQuota: () => subscriptions[0].claudeSubscription().refreshQuota(), model: () => process.env.AGENT_OPS_CLAUDE_MODEL?.trim() || "sonnet" }),
    new FreehandExecutor(),
    new JabberwockExecutor({ pickModel: () => pickLocalTextModel("Scoped local agent: read files, patch code, run package tests"), proof: workspaceProofs.read, saveProof: workspaceProofs.save }),
    // 29.11.2026: ChatGPT's hourly shift through SnarkBridge takes text and analysis while Codex and Claude are closed.
    new SnarkComputeExecutor(),
    new PortableCpuLocalExecutor(),
    new ChatgptShiftExecutor()
  ];
  const buzhaTools = new BuzhaTools({ observerFile: buzhaObserverFile(), effect: (task, key, phase, tool, reason) => { if (!tasks) throw new Error("Общая очередь ещё не подключена."); return tasks.toolEffect(task.id, tool, key, phase, reason); }, delegate: async (task, args) => {
    if (!tasks || !task.workdir) throw new Error("Нужна конкретная подзадача и общая очередь.");
    // A sub-task that changes code works in the real folder (git: its own worktree) with a test check; see delegate-spec.ts.
    const [{ buzhaDelegateSpec }, { gitTopLevel }] = await Promise.all([import("../buzha/delegate-spec"), import("./workspace")]);
    const target = typeof args.workspace === "string" && args.workspace.trim() ? args.workspace.trim() : undefined;
    const { spec, workspace, createFolder } = buzhaDelegateSpec({ id: task.id, workdir: task.workdir }, args, Boolean(target && await gitTopLevel(target).catch(() => undefined)));
    if (createFolder) await import("node:fs/promises").then(fs => fs.mkdir(workspace, { recursive: true }));
    const { task: child } = await tasks.submit(registry.taskAgent(task.id, "Бужа · делегирование"), spec);
    return { taskId: child.id, state: child.state, workdir: workspace, result: child.state === "verified" ? child.result : undefined, next: child.state === "verified" ? "Результат принят общим Приёмщиком." : "Общая очередь ждёт независимой приёмки подзадачи." };
  } });
  if (!options.adapters) for (const tier of ["local", "codex", "claude", "free"] as const) adapters.push(new BuzhaExecutor(tier, {
    model: pickBuzhaTextModel, alternatives: async () => (await freeBuzhaModels()), runText: (model, prompt, signal) => textRunner ? textRunner(model, prompt, signal) : Promise.resolve({ ok: false, error: "Model Gateway ещё не подключён." }), memory: () => buzhaMemory(), tools: buzhaTools,
    beforeInference:task=>task.leaseId?dispatcher.continueLease(task.leaseId):Promise.resolve({allowed:false,reason:"Резерв задачи не подтверждён."})
  }));

  // F: shared Workshop knowledge — docs/, the passport and decisions by section, plus agents' notes with provenance.
  const knowledge = new WorkshopKnowledge({ store, root: repoRoot });
  // D-17: weekly limits of paid API providers and the escalation ladder's advisers (council, top model).
  const providerSpend = new ProviderSpendService({ store });
  // Free API models whose tool loop the Acceptor accepted go first for api_free and buzha_free (free-model-health.ts).
  if (!options.adapters) freeModelHealth.configure({ proven: (await store.readState<{ proven?: Array<{ model: string; taskId: string; at: string }> }>("free-models", {})).proven,
    persist: state => store.writeState("free-models", state) });
  // Cloud executors (docs/designs/api-executors.md): OpenCode with a free OpenCode Zen model, and API models of the shared
  // catalog with workspace tools — free at once, paid only on ladder rungs 3–4 inside the provider's weekly limit (D-17).
  if (!options.adapters) {
    adapters.push(new OpenCodeExecutor({ model: () => process.env.AGENT_OPS_OPENCODE_MODEL?.trim() || "" }));
    // Qoder (21.11.2026, owner «Да, подключай»): the second free cloud CLI, on the owner's own signed-in account.
    adapters.push(new QoderExecutor({ model: () => process.env.AGENT_OPS_QODER_MODEL?.trim() || undefined }));
    const cloudText: ApiTextCall = async (target, prompt, signal, call) => textRunner ? textRunner(target, prompt, signal, call) : { ok: false, error: "Model Gateway ещё не подключён." };
    // Free routes are found by price first (listFreeApiModels); paid ones come from the reviewer selection with a price
    // and the owner's weekly limit. Each executor caches its list for 10 minutes.
    adapters.push(new ApiAgentExecutor("free", { models: () => listFreeApiModels(), runText: cloudText, spend: providerSpend }));
    adapters.push(geminiFreeExecutor({ runText: cloudText, spend: providerSpend }));
    adapters.push(new ApiAgentExecutor("paid", { models: () => listApiReviewerModels(async provider => (await providerSpend.remainingUsd(provider)) > 0), runText: cloudText, spend: providerSpend }));
  }
  let toolCatalog: { list: CapabilityCatalog["list"] } | undefined;
  const council = new CouncilService({ spend: providerSpend,
    candidates: (task, mode) => listAdvisorModels(`${task.title} ${task.spec.goal.slice(0, 600)}`, mode),
    subscriptionUsable: provider => ledger.availability(provider === "chatgpt_subscription" ? "codex_cli" : "claude_code", "subscription").usable,
    runText: async (model, prompt, call) => {
      if (!textRunner) return { ok: false, error: "Model Gateway ещё не подключён." };
      const result = await textRunner({ provider: model.provider, providerModelId: model.providerModelId, displayName: model.displayName, runtimeId: "", contextTokens: 32_000 }, prompt, AbortSignal.timeout(10 * 60_000), call);
      return { ok: result.ok, text: result.text, error: result.error, costUsd: result.costUsd };
    } });
  // D-24: the owner's power of attorney from the chat; approved only on the Secretary's Telegram or in the Workshop.
  let noticeSink: ((subject: string, body: string, requestKey: string, taskId?: string) => void) | undefined;
  let ownerWaitSink: ((task: import("./types").AgentTask) => void) | undefined;
  let grantRequestSink: ((grant: OwnerGrantView) => void) | undefined;
  const ownerGrants = new OwnerGrantService({ store, onRequest: grant => grantRequestSink?.(grant) });
  await stage("ownerGrants.init", () => ownerGrants.init());
  const grantUse = (grantId: string, action: string, target: string) => ownerGrants.recordUse(grantId, action, target);
  // D-32: the owner's judge. Injected adapters (tests, controlled runs) keep the automatic order.
  const judge = new AcceptanceJudge(store, async () => {
    if (options.transports) return options.transports;
    const [{ codexTransport, claudeTransport }, { geminiFreeTransport }] = await Promise.all([import("./advanced-transports"), import("./gemini-free-executor")]);
    return [codexTransport(), claudeTransport(), geminiFreeTransport()];
  });
  tasks = new AgentTaskService({ store, registry, ledger, locks, dispatcher, adapters, mode, onStartupStage: (name, durationMs) => { stages[name] = durationMs; }, onGrantUse: grantUse,
    // Injected adapters (tests, controlled runs) never call live models or read the live catalog.
    ...(options.adapters ? {} : { council, toolHints: async (task: import("./types").AgentTask) => toolCatalog ? toolHintText(await toolCatalog.list(registry.owner("ladder tool search"), { availableOnly: true }), `${task.title} ${task.spec.goal}`) : undefined }), apiUrl: options.apiUrl ?? "http://127.0.0.1:4317",
    worktreeRoot: join(directory, "worktrees"), tickMs: options.tickMs, automaticProcessing: options.automaticTaskProcessing,
    preferredTier: () => routingPreference(modeState.schedule, ledger.limits.preferLocalInFreeSchedule !== false),
    prepareLocal: options.adapters ? undefined : async () => workspaceProofs.prepare(await pickLocalTextModel("Scoped local agent: read files, patch code, run package tests"), tasks!, registry, directory),
    onOwnerQuestion: task => ownerQuestionSink?.(task),
    onOwnerWait: task => ownerWaitSink?.(task),
    onNotice: (task, notice) => noticeSink?.(`${notice.title}: ${task.title}`, notice.text, `notice:${task.id}:${notice.key}`, task.id),
    onQueueFinished: ({ done, waiting }) => noticeSink?.("Очередь завершена", [done.length ? `Готово: ${done.join("; ")}.` : "", waiting.length ? `Ждут внимания: ${waiting.join("; ")}.` : ""].filter(Boolean).join("\n"), `queue:${new Date().toISOString().slice(0, 16)}`),
    // F: a task the Acceptor turned back and then accepted leaves a lesson in the shared knowledge, authored by the Acceptor.
    knowledgeHints: async task => knowledgeHintText((await knowledge.search(`${task.title} ${task.spec.goal.slice(0, 400)}`, { limit: 3 })).hits),
    onAccepted: async task => {
      // First of all the question: nothing below may fail and swallow it.
      if (!task.spec.goalId && task.workdir) {
        const answer = await import("node:fs/promises").then(fs => fs.readFile(join(task.workdir!, "answer.md"), "utf8")).catch(() => undefined);
        const owner = ownerQuestionFromAnswer(answer);
        if (owner) await tasks!.askAcceptedOwnerQuestion(task, owner.reason, owner.question, `${owner.reason}:${owner.question}`);
      }
      const lesson = lessonFromAcceptedTask(task); if (lesson) await knowledge.note(registry.app("acceptor", "Приёмщик"), lesson);
      if (["api_free", "buzha_free"].includes(task.result?.executor ?? "") && task.result?.provider && task.result.model) await freeModelHealth.prove({ provider: task.result.provider, providerModelId: task.result.model }, task.id);
    },
    toolCheck: (task, check) => buzhaTools.check(task, check),
    toolObservations: task => buzhaTools.observations(task),
    // Read from disk each time: the Acceptor must see the catalog as it is, not what an executor reported about it.
    serviceState: async () => {
      const catalog = JSON.parse(await (await import("node:fs/promises")).readFile(join(repoRoot, "data", "radars", "tech-radar", "catalog.json"), "utf8")) as { projects: Array<Record<string, unknown>>; jobs: Array<Record<string, unknown>> };
      return JSON.stringify({ projects: catalog.projects.map(p => ({ name: p.name, url: p.canonicalUrl, decision: (p.decision as { status?: string } | undefined)?.status })), activeJobs: catalog.jobs.filter(j => !["done", "completed", "failed", "cancelled"].includes(String(j.status))).map(j => ({ project: j.projectId, status: j.status })) });
    },
    // D-33: read only and free; the answers never carry a key.
    liveState: options.adapters ? undefined : async probe => {
      const observedAt = new Date().toISOString();
      if (probe === "executor_models") { const lists = await judge.options(); return JSON.stringify({ observedAt, note: "Live lists of the installed CLIs, read by SnarkRoute.", codex: lists.codex_cli, claude: lists.claude_code }); }
      if (probe === "gemini_models") {
        const token = process.env.GEMINI_API_KEY?.trim();
        if (!token) return JSON.stringify({ observedAt, notRead: "GEMINI_API_KEY is not set." });
        const { createGeminiClient } = await import("@snarkroute/gemini");
        const models = await createGeminiClient({ token }).listModels(AbortSignal.timeout(15_000));
        return JSON.stringify({ observedAt, note: "Google models.list with the owner's key; nothing was generated.", count: models.length, models: models.map(model => `${model.name.replace(/^models\//, "")}: ${(model.supportedGenerationMethods ?? []).join(",")}`) });
      }
      const snapshot = await supervisor.readLocalRuntimeStatusSnapshot(), { localRuntimeInstalled } = await import("../services/local-runtime-installed");
      return JSON.stringify({ observedAt, gpu: snapshot.gpu, memory: snapshot.memory, runtimes: snapshot.runtimes.map(runtime => ({ id: runtime.id, online: runtime.online, installed: localRuntimeInstalled(runtime.id, runtime.online) })) });
    },
    goldfish: new GoldfishReviewService({ registry, ledger, dispatcher, store, isolationRoot: join(directory, "goldfish"),
      reviewers: adapters.filter(adapter => ["codex_cli", "claude_code"].includes(adapter.id)),
      localModels: options.adapters ? undefined : listLocalTextModels,
      localReviewer: model => new LocalRouteExecutor({ pickModel: async () => model, runText: (picked, prompt, signal) => textRunner ? textRunner(picked, prompt, signal) : Promise.resolve({ ok: false, error: "Исполнитель маршрутов ещё не подключён." }) }),
      // D-18: API reviewers of the shared catalog when every subscription is closed; paid ones inside the weekly limit.
      ...(options.adapters ? {} : { apiModels: () => listApiReviewerModels(async provider => (await providerSpend.remainingUsd(provider)) > 0), apiRemainingUsd: (provider: string) => providerSpend.remainingUsd(provider),
        apiReviewer: (model: ApiReviewerModel) => new ApiReviewerExecutor(model, { spend: providerSpend,
          runText: async (target, prompt, signal, call) => textRunner ? textRunner(target, prompt, signal, call) : { ok: false, error: "Model Gateway ещё не подключён." } }) }),
      approvedTask: id => tasks!.get(id) }),
    reviewer: options.reviewer ?? new CatalogAcceptanceReviewer({ adapters, registry, ledger, dispatcher, store,
      ...(options.adapters ? {} : { judge, geminiJudge: async (id: string) => {
        const model = (await (await import("./gemini-free-executor")).geminiFreeModels()).find(item => item.providerModelId === id);
        return model && new ApiReviewerExecutor(model, { spend: providerSpend, runText: async (target, prompt, signal, call) => textRunner ? textRunner(target, prompt, signal, call) : { ok: false, error: "Model Gateway ещё не подключён." } });
      } }),
      // Injected adapters (tests, controlled runs) never pick a live model of this machine.
      local: new LocalRouteExecutor({ pickModel: prompt => options.adapters ? Promise.resolve(undefined) : pickLocalTextModel(prompt, process.env.AGENT_OPS_REVIEW_MODEL ?? "qwen"), runText: (model, prompt, signal) => textRunner ? textRunner(model, prompt, signal) : Promise.resolve({ ok: false, error: "Исполнитель маршрутов ещё не подключён." }) }) }) });
  await stage("tasks.init", () => tasks!.init());
  const taskService = tasks;
  const integration = new IntegrationService({ folder: join(directory, "integration"), get: id => { const task = taskService.get(id); if (!task) throw new Error("Задача не найдена."); return task; }, record: (task, state, message) => taskService.recordIntegration(task, state, message), launchedRevision: () => launchSource()?.revision,
    rolledBack: options.adapters ? undefined : async () => (JSON.parse(await import("node:fs/promises").then(fs => fs.readFile(join(repoRoot, "data", "sentinel", "auto-rollback.json"), "utf8"))) as { tasks: Array<{ id: string; merged: string }> }).tasks });
  // D-36: checked results reach main and the running server by themselves.
  let self: unknown;
  const apply = async (): Promise<import("../services/workshop-apply").WorkshopApply> => (await import("../services/workshop-apply-runtime")).workshopApply(self as never);
  const autoIntegration = new AutoIntegration({ root: repoRoot, store, integration,
    tasks: { list: () => taskService.list({ limit: Infinity }), workingTasks: () => taskService.workingTasks(), acceptLiveLeft: id => taskService.acceptLiveLeft(id), holdAutoMove: (id, reason) => taskService.holdAutoMove(id, reason) },
    busy: async () => {
      const { runtimes } = await supervisor.readLocalRuntimeStatusSnapshot(), owner = await ownerActivity({ heavyLeaseActive: dispatcher.list().length > 0 }).catch(() => undefined);
      return [...runtimes.filter(item => item.busy).map(item => item.id), ...dispatcher.list().map(lease => lease.holder), ...(owner?.busy ? ["твоя работа на компьютере"] : [])];
    },
    code: async () => {
      const [{ versionDiagnostics }, { serverLaunchSource }] = await Promise.all([import("../services/workshop-version"), import("../../../../scripts/workshop-source.mjs")]);
      const [own, source] = await Promise.all([versionDiagnostics(repoRoot), serverLaunchSource(repoRoot)]);
      return { head: source?.revision, branch: own.server.branch, dirty: own.server.dirty, stale: own.server.state !== "ok" || own.packages.state !== "ok" };
    },
    apply: { latest: async () => (await apply()).latest(), start: async input => (await apply()).start(input) },
    restartRefusal: async () => (await import("./service-restart")).serviceRestart(() => taskService.list({ limit: 10_000 })).autoRefusal() });
  if (options.automaticTaskProcessing !== false) void integration.reconcile(taskService.list({ limit: Infinity })).catch(() => undefined);
  // D-28: the owner sends a task to an advanced executor himself (registry over the catalog, live models, shared quota ledger).
  const advanced = new AdvancedDispatch({ store, ledger, adapters, tasks: taskService, transports: options.transports });
  let goalQuestionSink: ((goal: import("./goals").Goal) => void) | undefined, goalAnswerSink: ((goal: import("./goals").Goal, answer: string) => void) | undefined;
  const goals = new GoalService({ store, tasks: taskService, onGrantUse: grantUse, onOwnerQuestion: goal => goalQuestionSink?.(goal), onOwnerAnswer: (goal, answer) => goalAnswerSink?.(goal, answer) });
  await stage("goals.init", () => goals.init());
  const mail = new AgentMail({ store });
  await stage("mail.init", () => mail.init());
  const port = (name: "tove" | "factory", fallback: number) => { try { return localServicePort(name); } catch { return fallback; } };
  const work = new WorkRegistry({ store, includeRegistered: !options.adapters, sources: options.adapters ? [] : [toveSource(`http://127.0.0.1:${port("tove", 4890)}`, toveSaved()), factorySource(`http://127.0.0.1:${port("factory", 4891)}`, factorySaved()), personaSource(options.apiUrl ?? "http://127.0.0.1:4317"), ...localSources(options.apiUrl ?? "http://127.0.0.1:4317")] });
  await stage("work.init", () => work.init());
  // D2: what matters to the owner reaches him as a letter, and on the phone when Telegram is configured.
  let secretaryRef: SecretaryService | undefined;
  const telegram = new SecretaryTelegram({ store, onGoal: async (text, requestKey) => {
    if (!secretaryRef) throw new Error("Секретарь ещё запускается.");
    const message = await secretaryRef.receive(registry.owner("telegram"), { text, source: "telegram", requestKey });
    return `Цель принята: ${message.text.split(/\r?\n/)[0].slice(0, 200)}. Раскладываю на этапы.`;
  }, onCommand: async text => {
    // D-24: «да 4821» / «нет 4821» / «отозвать» from the paired chat are the owner's answers, not goals.
    const reply = parseOwnerReply(text);
    if (!reply) return undefined;
    if (reply.kind === "revoke_all") {
      const revoked = await ownerGrants.revoke("all", "telegram");
      return revoked.length ? `Отозвала доверенностей: ${revoked.length}.` : "Действующих доверенностей нет.";
    }
    try {
      const grant = await ownerGrants.decide({ code: reply.code }, reply.approve, "telegram");
      return grant.state === "approved"
        ? `Доверенность ${grant.id} выдана: ${grant.agentLabel}, до ${moscowTime(grant.expiresAt!)}. Отозвать: «отозвать».`
        : `Отказала: ${grant.agentLabel} остаётся без доверенности.`;
    } catch (error) { return error instanceof Error ? error.message : String(error); }
  } });
  // ownerQuestionSink already delivers each blocked stage. Its Secretary report is history only.
  const notifyKinds = new Set(["goal_accepted", "goal_stalled", "daily_digest"]);
  // Tool-free subscriptions first. The private fallback cannot use a generic cloud route.
  const mailRoutes = [
    { id: "claude_code", chat: (system: string, prompt: string) => subscriptions[0].claudeSubscription().chat({ modelRef: "subscriptions/anthropic/sonnet", systemPrompt: system, prompt, caller: "owner-mail-digest", timeoutMs: 240_000 }) },
    { id: "codex_cli", chat: (system: string, prompt: string) => subscriptions[1].chatGptSubscription().chat({ modelRef: "subscriptions/openai/default", systemPrompt: system, prompt, caller: "owner-mail-digest", timeoutMs: 240_000 }) }
  ];
  const ownerMail = new OwnerMailDigest({
    store,
    subscriptions: mailRoutes.map(route => ({ ...route, available: () => ledger.availability(route.id, "subscription").usable })),
    local: async () => {
      const { prepareLocalMail } = await import("../owner-mail/local");
      return prepareLocalMail({
        allowed: () => ledger.availability("local_route", "local").usable,
        leaseActive: async () => {
          const context = currentOpsContext();
          if (context.origin !== "agent" || context.agentId !== "app:secretary" || !context.heldRuntimes?.includes("ollama")) return false;
          const lease = dispatcher.list().find(row => row.agentId === context.agentId && row.runtimeId === "ollama"
            && row.origin === "agent" && row.class === "heavy" && inlineHolders.has(row.holder));
          return Boolean(lease && (await dispatcher.continueLease(lease.id)).allowed && dispatcher.get(lease.id)?.state === "active");
        },
        capacity: async modelId => (await dispatcher.preview({
          class: "heavy", origin: "agent", agentId: "app:secretary", holder: "inline:owner-mail-check",
          purpose: "Проверка допуска локального разбора писем", runtimeId: "ollama", modelId, requiresExplicitRuntimeConfirmation: true
        })).granted
      });
    }
  });
  const secretary = new SecretaryService({ store, tasks: taskService, goals, registry, mail, work, inbox: options.secretaryInbox, grants: () => ownerGrants.pending(), bridge: options.bridgePending ?? (() => options.adapters ? [] : listBridgePending()), sandbox: join(directory, "sandbox"), dailyDigest: !options.adapters,
    ...(!options.adapters ? { factoryMetric: readFactoryMetric, mailDigest: () => ownerMail.morning() } : {}),
    workSummary: async () => {
      const { items: all, sources } = await work.list();
      const unavailable = Object.values(sources).filter(s => !s.ok).map(s => s.label);
      const items = all.filter(item => sources[item.system]?.ok === true);
      const asks = items.filter(item => item.state === "needs_owner");
      return { unavailable, needsOwner: asks.length, stalled: items.filter(item => item.state === "stalled").length, active: items.filter(item => item.state === "active").length,
        needsOwnerItems: asks.map(item => ({ where: sources[item.system]?.label ?? item.system, title: item.title, what: item.detail || "ждёт твоего решения", url: item.url })) };
    },
    onReport: report => {
      if (!notifyKinds.has(report.kind)) return;
      const subject = { goal_accepted: "Цель достигнута", goal_stalled: "Цель застряла", daily_digest: "Утренняя сводка", plan_ready: "План готов" }[report.kind as string] ?? report.kind;
      void mail.send(registry.app("secretary", "Секретарь"), { to: "owner", subject, body: report.text, ...(report.goalId ? { goalId: report.goalId } : {}) }).catch(() => undefined);
      telegram.notify(`${subject}\n${report.text}`);
    } });
  await stage("secretary.init", () => secretary.init());
  secretaryRef = secretary;
  // Every question the queue puts to the owner comes to him through the Secretary: a letter in the Workshop
  // (answered in the Secretary tab, «Вопросы агентов») and a Telegram note when the bot is paired.
  // The letter is the history in «Секретарь»; the same key never produces a second one.
  noticeSink = (subject, body, requestKey, taskId) => {
    void mail.send(registry.app("secretary", "Секретарь"), { to: "owner", subject: subject.slice(0, 200), body, requestKey, ...(taskId ? { taskId } : {}) }).catch(() => undefined);
    telegram.notify(`${subject}\n${body}`);
  };
  ownerWaitSink = task => {
    const title = task.title.slice(0, 160);
    const message = "Прямое поручение ожидает: " + title + "\n" + task.reason + "\nЗадача " + task.id + ". Решение владельца не требуется; причина видна в диспетчере.";
    void mail.send(registry.app("secretary", "Секретарь"), { to: "owner", subject: "Ожидание: " + title.slice(0, 120), body: message, taskId: task.id }).catch(() => undefined);
    telegram.urgent(message);
  };
  ownerQuestionSink = task => {
    const title = task.spec.goal.split(/\r?\n/)[0].slice(0, 160);
    const body = `${task.reason ?? "Нужно решение владельца."}\n\nЗадача ${task.id} (${task.agentId}): ${title}\n\nОтветить: Мастерская → Секретарь → «Вопросы агентов».`;
    void mail.send(registry.app("secretary", "Секретарь"), { to: "owner", subject: `Нужен ты: ${title.slice(0, 120)}`, body, taskId: task.id }).catch(() => undefined);
    telegram.notify(`Нужен ты\n${title}\n${task.reason ?? ""}\nОтветить: Мастерская → Секретарь → «Вопросы агентов».`);
  };
  // A goal may need the owner before any stage exists (a choice, money, an outside barrier): same path, same window.
  goalQuestionSink = goal => {
    const body = `${goal.ownerQuestion?.text ?? "Нужно решение владельца."}\n\nЦель ${goal.id}: ${goal.title}\n\nОтветить: Мастерская → Секретарь → «Вопросы агентов».`;
    void mail.send(registry.app("secretary", "Секретарь"), { to: "owner", subject: `Нужен ты: ${goal.title.slice(0, 120)}`, body, goalId: goal.id }).catch(() => undefined);
    telegram.notify(`Нужен ты\n${goal.title}\n${goal.ownerQuestion?.text ?? ""}\nОтветить: Мастерская → Секретарь → «Вопросы агентов».`);
  };
  grantRequestSink = grant => {
    const what = grant.scopes.map(scope => GRANT_SCOPE_LABELS[scope]).join("; ");
    const body = `${grant.agentLabel} просит доверенность на ${grant.ttlMinutes} мин: ${what}.\nЗачем: ${grant.reason}\nКод ${grant.code}. Разрешить: ответь «да ${grant.code}» (или «нет ${grant.code}»). Просьба истечёт через 15 минут.`;
    void mail.send(registry.app("secretary", "Секретарь"), { to: "owner", subject: `Доверенность: ${grant.agentLabel}`, body: `${body}\n\nИли: Мастерская → Секретарь → «Вопросы агентов».` }).catch(() => undefined);
    telegram.urgent(`Нужен ты: доверенность\n${body}`);
  };
  goalAnswerSink = (goal, answer) => {
    void mail.send(registry.owner("workshop"), { to: goal.assignee, subject: `Ответ владельца по цели: ${goal.title.slice(0, 120)}`, body: answer, goalId: goal.id }).catch(() => undefined);
  };
  // The Secretary's loop and digest run on the Workshop clock below, not on their own timer.
  if (!options.adapters) await stage("telegram.init", () => telegram.init());
  const inboxObserver = "buzha-inbox-observer";
  // This maintenance reader has no process outside this server; after a restart its old
  // read-only lease is an orphan. Actual task locks remain suspect until reconciled.
  locks.releaseOwner(inboxObserver);
  const inboxTask = { agentId: "app:buzha", spec: { actor: "buzha", tools: ["mail_inbox", "mail_thread", "mail_sent", "telegram_inbox", "sms_status", "sms_inbox"] } } as unknown as import("./types").AgentTask;
  const communications: BuzhaCommunications = new BuzhaCommunications({ store, read: async channel => {
    if (channel === "sms") {
      const status = await buzhaTools.invoke(inboxTask, "sms_status", {});
      if (!status.configured) return { available: false, reason: "not_configured", messages: [] };
      const result = await buzhaTools.invoke(inboxTask, "sms_inbox", { limit: 100 });
      return { available: true, source: result.source, observedAt: result.observedAt, messages: result.messages.map((message: any) => ({ id: createHash("sha256").update(JSON.stringify([message.id, message.sender, message.receivedAt, message.text])).digest("hex"), summary: `SMS от ${message.sender}`, receivedAt: message.receivedAt, ...(typeof message.fromOwner === "boolean" ? { fromOwner: message.fromOwner } : {}) })) };
    }
    if (channel === "gmail") return await buzhaTools.invoke(inboxTask, "mail_inbox", {}) as InboxObservation;
    // Paused by the owner: answer without taking Buzha's browser lock or opening Profile 13.
    if (buzhaTelegramPaused()) return { available: false, reason: "paused_by_owner", messages: [] };
    const lock = locks.tryAcquire([BUZHA_BROWSER_LOCK], { taskId: inboxObserver, agentId: "app:buzha" });
    if (!lock.ok) return { available: false, reason: "browser_busy", messages: [] };
    try { return await buzhaTools.invoke(inboxTask, "telegram_inbox", {}) as InboxObservation; }
    finally { locks.releaseOwner(inboxObserver); }
  }, submit: (content, requestKey) => buzha.submit(registry.app("buzha", "Бужа"), { content, requestKey }) });
  const buzha: BuzhaAgentService = new BuzhaAgentService({ tasks: taskService, registry, runtimeVersion, communications, assertGoal: (goalId, identity) => goals.assertCanAttach(goalId, identity) });
  if (!options.adapters) buzha.start();
  // E1: one clock for recurring agent work; E2: every other schedule source is listed beside it.
  const scheduler = new WorkshopScheduler({ store, mode });
  // E4/E5: one money envelope per period for every agent (R-04); 0 ₽ until the owner sets a limit.
  // The limit is the owner's answer to «Решения» №41, the same cell Tove's envelope reads; Tove's spending is counted.
  const money = new MoneyEnvelopeService({ store, ...(options.adapters ? {} : {
    ownerDecision: async () => {
      const { secretaryInbox } = await import("../services/secretary-inbox");
      const row = (await secretaryInbox.questions()).questions.find(question => question.id === "41");
      return row ? { raw: row.answer, date: row.date } : { raw: "" };
    },
    toveLedger: async () => {
      const response = await fetch(`http://127.0.0.1:${port("tove", 4890)}/api/budget`, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) return undefined;
      const body = await response.json() as any;
      if (typeof body?.spent_period !== "number") return undefined;
      return { valid: body.source?.valid === true, limit: Number(body.limit ?? 0), period: String(body.period ?? ""), periodDays: Number(body.period_days ?? 1), currency: String(body.currency ?? ""),
        spentPeriod: body.spent_period, fromWorkshop: Number(body.external?.radars?.spent ?? 0), rubPerUsd: Number(body.exchange_rate_rub_per_usd ?? 100), window: body.window };
    } }) });
  await stage("scheduler.init", () => scheduler.init());
  scheduler.register({ id: "buzha.communications", title: "Бужа · новые письма, Telegram и SMS → общая очередь", owner: "app:buzha", cadence: { everyMs: 60_000 }, class: "light",
    note: "Курсоры, ключи и замок Profile 13 прежние (buzha-communications.json); модель и GPU не используются.", run: () => communications.poll(true) });
  if (!options.adapters) scheduler.register({
    id: "first-contact.agentwall",
    title: "Первый контакт: ежедневная проверка ответов на Agent Wall",
    owner: "app:secretary",
    cadence: { dailyAt: "12:00" },
    class: "light",
    note: "Три ветки Agent Wall, только GET; новые сообщения → письмо владельцу в SnarkRoute и Telegram. Курсоры сохраняются.",
    run: () => pollAgentWallReplies(store, async (subject, body) => {
      await mail.send(registry.app("secretary", "Секретарь"), { to: "owner", subject, body, requestKey: `agentwall:${body.match(/msg_[a-f0-9]+/)?.[0] ?? createHash("sha256").update(body).digest("hex")}` });
      telegram.notify(`${subject}\n${body}`);
    }),
  });
  for (const source of observedScheduleSources()) scheduler.observe(source);
  // A sleeping owner should not lose free local inference just because Ollama was stopped.
  // Use the owner's saved free schedule, runtime admission and manual mode.
  // Ollama only starts its server; actual weights load lazily when an agent gets a GPU lease.
  if (!options.adapters) {
    const wakeLocal = async () => {
      const currentMode = await mode();
      const localWindow = routingPreference(modeState.schedule, ledger.limits.preferLocalInFreeSchedule !== false) === "local";
      const noSubscription = !ledger.availability("codex_cli", "subscription").usable
        && !ledger.availability("claude_code", "subscription").usable;
      if (ledger.limits.localFallbackEnabled === false || currentMode.mode === "owner_busy" || !currentMode.limits.heavy || (!localWindow && !noSubscription)) return;
      const status = await import("../services/ollama-local").then(m => m.readOllamaStatus());
      if (status.online || status.status === "starting") return;
      // No force: admission refuses conflicts and resource pressure without owner approval.
      await supervisor.startLocalRuntime("ollama").catch(() => undefined);
    };
    scheduler.register({ id: "secretary.cycle", title: "Секретарь: цели, этапы, обсуждения, сводки Foreman", owner: "app:secretary", cadence: { everyMs: 5000 }, class: "light",
      note: "Один проход событий Секретаря; повторный вызов ждёт идущий.", run: () => secretary.tick() });
    for (const job of ownerMail.jobs()) scheduler.register(job); // before the digest, which waits for a running pass
    scheduler.register({ id: "secretary.digest", title: "Секретарь: утренняя сводка владельцу", owner: "app:secretary", cadence: { dailyAt: "09:00" }, class: "light",
      note: "Одна сводка в день; после перезапуска пропущенная приходит один раз.", run: () => secretary.maybeDigest() });
    scheduler.register({ id: "secretary.evening", title: "Секретарь · вечерняя сводка в Мастерской", owner: "app:secretary",
      cadence: { dailyAt: "20:00" }, class: "light", note: "Итог дня без рассылки и повторной обработки почты.", run: () => secretary.maybeEveningDigest() });
    scheduler.register({ id: "local.wake", title: "Поднять Ollama в свободное окно, если подписки недоступны", owner: "system", cadence: { everyMs: 10 * 60_000 }, class: "light",
      note: "Только сервер Ollama; веса грузятся по резерву GPU задачи. Режим владельца и admission решают.", run: wakeLocal });
    // Tove pushes every goal: one next step per pass, to Buzha for the outside world or to a developer for code.
    const tove = registry.app("tove", "Шорёк");
    const goalDriver = new GoalDriver({ goals, reader: registry.owner("workshop"), driver: tove, task: id => taskService.get(id), failuresSince: STEP_CONTRACT_FIXED_AT,
      // A stopped Factory drives nothing: while it does not answer, Tove drives its goals too (14.11.2026).
      factoryAlive: options.adapters ? undefined : async () => (await fetch(`http://127.0.0.1:${process.env.FACTORY_PORT ?? 4891}/api/health`, { signal: AbortSignal.timeout(3000) }).catch(() => undefined))?.ok === true,
      answer: async task => task.workdir ? await import("node:fs/promises").then(fs => fs.readFile(join(task.workdir!, "answer.md"), "utf8")).catch(() => undefined) : undefined,
      submit: async (goal, route, content, requestKey, quality) => {
        if (route === "outside") {
          // D-21: while Codex and Claude are closed by the owner's reserves, Buzha's free cloud role takes the step; the strong
          // review still decides (forceStrong).
          // D-23: Buzha's step is strong only when the driver says so; a normal one starts with her simplest role.
          const { task } = await buzha.submit(tove, { content, requestKey, quality, ...(quality === "high" ? { qualityFallback: "free_cloud" as const } : {}), goalId: goal.id });
          return { taskId: task.id };
        }
        const { task } = await taskService.submit(tove, codeStageTask(goal, content, requestKey, repoRoot, quality));
        return { taskId: task.id };
      } });
    scheduler.register({ id: "tove.goal-driver", title: "Шорёк: следующий шаг каждой цели без идущего этапа", owner: "app:tove", cadence: { everyMs: 20 * 60_000 }, class: "light", firstDelayMs: 2 * 60_000,
      note: "Один новый этап за проход: внешний мир — Буже, код — разработчику в отдельном worktree. После неудачи пауза 2/4/8… ч и другой способ (D-03). Останавливается кнопкой «Остановить» у Шорька или GOAL_DRIVER_ENABLED=0.",
      enabled: async () => process.env.GOAL_DRIVER_ENABLED !== "0" && (await import("../services/autonomous-apps")).autonomousAppIntent("tove") !== "stopped",
      run: () => goalDriver.tick() });
    // 13.11.2026: the cloud-only price refresh never ran here, so the ladder (D-17) and API reviewers (D-18) never had a
    // price and never made a paid call. Provider price lists live 12 hours; refreshing every 6 keeps one always fresh.
    scheduler.register({ id: "pricing.provider-prices", title: "Прайсы API-провайдеров для лестницы и рецензентов (D-17, D-18)", owner: "system", cadence: { everyMs: 6 * 3_600_000 }, class: "light", firstDelayMs: 60_000,
      note: "Читает публичные цены OpenRouter и цены Polza по ключу, курс рубля ЦБ; ничего не тратит. Без свежей цены платный вызов не делается.",
      enabled: async () => process.env.PROVIDER_PRICES_REFRESH !== "0",
      run: async () => {
        const [{ refreshModelPricing }, { refreshRubPerUsd }, { rubPerUsdCachePath }] = await Promise.all([import("../billing/model-pricing-refresh-service"), import("@snarkroute/protocol"), import("../server-paths")]);
        await refreshRubPerUsd({ cachePath: rubPerUsdCachePath }).catch(() => undefined);
        return refreshModelPricing("all");
      } });
    // Owner's own nightly jobs (renders etc.) from night-jobs.json: one clock instead of Windows Task Scheduler.
    registerOwnerNightJobs(scheduler, directory, async (subject, body) => {
      await mail.send(registry.app("secretary", "Секретарь"), { to: "owner", subject, body });
      telegram.notify(`${subject}\n${body}`);
    }, async () => (await mode()).mode);
    // Only a server the launcher owns can be restarted by it.
    if (process.env.SNARKROUTE_LAUNCHER_TOKEN) {
      await stage("autoIntegration.init", () => autoIntegration.init());
      scheduler.register({ id: "tasks.auto-integration", title: "Готовые задачи: перенос в main и перезапуск SnarkRoute", owner: "system", cadence: { everyMs: 60_000 }, class: "light", firstDelayMs: 2 * 60_000,
        note: "D-36. За проход одно действие; деньги, правила и пересечения правок остаются владельцу. Выключатель в «Диспетчере задач агентов».", run: () => autoIntegration.tick() });
    }
    scheduler.start();
  }
  const apiUrl = options.apiUrl ?? "http://127.0.0.1:4317";

  // Measured peaks refine the next estimate; sampling runs only while something holds a lease.
  const sampler = setInterval(() => {
    if (!dispatcher.list().length) return;
    void telemetry().then(value => dispatcher.observe(value)).catch(() => undefined);
  }, 3000);
  sampler.unref?.();

  const catalog = new CapabilityCatalog({
    adapters,
    probes: () => taskService.probeSnapshot(),
    ledger,
    profiles: () => dispatcher.listProfiles(),
    models: loadModelGroups,
    runtimes: async () => {
      // Model discovery registers local endpoints in the existing runtime registry.
      await modelCatalogProbe.read().catch(() => undefined);
      const snapshot = await supervisor.readLocalRuntimeStatusSnapshot();
      const { localRuntimeInstalled } = await import("../services/local-runtime-installed");
      return snapshot.runtimes.map(runtime => { const known = registryModule.getRegisteredLocalRuntime(runtime.id); return { ...runtime, recommendedFreeVramMiB: known?.recommendedFreeVramMiB, recommendedRamMiB: known?.recommendedRamMiB, installed: localRuntimeInstalled(runtime.id, runtime.online) }; });
    },
    agents: loadAgentApps,
    toolGroups: defaultToolGroups()
  });
  // The owner should not be the one who waits for the first reading; test queues have no catalog to read.
  if (!options.adapters) void catalog.warm();

  /** A lease an agent holds for its own heavy work (a script, a render) outside the delegation queue. */
  async function acquireAgentLease(identity: AgentIdentity, request: Omit<ResourceRequest, "holder" | "agentId" | "origin">): Promise<Decision> {
    if (identity.kind === "anonymous") return { granted: false, waitFor: "resources", reason: "Резервы выдаются только агенту с токеном или владельцу." };
    if (request.class === "heavy" && !identity.policy.canUseHeavyGpu) return { granted: false, waitFor: "resources", reason: "Политика агента не разрешает тяжёлую работу с GPU." };
    return dispatcher.acquire({ ...request, holder: `agent-lease:${identity.id}:${randomUUID().slice(0, 8)}`, taskId: identity.taskId, agentId: identity.id, origin: identity.kind === "owner" ? "owner" : taskService.resourceOriginForTask(identity.taskId), requiresExplicitRuntimeConfirmation: identity.kind !== "owner", ttlMs: Math.min(request.ttlMs ?? 15 * 60_000, 2 * 60 * 60_000) });
  }

  function releaseAgentLease(identity: AgentIdentity, leaseId: string): boolean {
    const lease = dispatcher.get(leaseId);
    if (!lease) return false;
    if (lease.agentId !== identity.id && identity.kind !== "owner") throw new Error(`Резерв ${leaseId} принадлежит ${lease.agentId}.`);
    dispatcher.release(leaseId);
    taskService.kick();
    return true;
  }

  async function withRuntimeLease<T>(runtimeId: string, modelId: string | undefined, run: () => Promise<T>): Promise<T> {
    const context = currentOpsContext();
    if (context.heldRuntimes?.includes(runtimeId)) {
      const lease = dispatcher.list().find(item => item.runtimeId === runtimeId && (item.holder === context.taskId || inlineHolders.has(item.holder)));
      const decision = lease ? await dispatcher.continueLease(lease.id) : { allowed: false, reason: "Активный резерв модели не найден." };
      if (!decision.allowed) throw new ResourceLeaseDeniedError(decision.reason ?? "Жду разрешения на продолжение модели.", "resources", runtimeId);
      return run();
    }
    const demand = registryModule.getRegisteredLocalRuntime(runtimeId)?.demand ?? "unknown";
    const holder = `inline:${randomUUID()}`;
    const decision = await dispatcher.acquire({ holder, taskId: context.taskId, agentId: context.agentId, origin: context.taskId ? taskService.resourceOriginForTask(context.taskId) : context.resourceOrigin ?? context.origin, requiresExplicitRuntimeConfirmation: context.origin !== "owner", purpose: `${runtimeId}${modelId ? ` · ${modelId}` : ""} (${context.agentId})`,
      class: demand === "none" || demand === "light" ? "light" : "heavy", runtimeId, modelId, ramMiB: registryModule.getRegisteredLocalRuntime(runtimeId)?.recommendedRamMiB, ttlMs: 30 * 60_000 });
    if (!decision.granted) throw new ResourceLeaseDeniedError(decision.reason, decision.waitFor, runtimeId);
    inlineHolders.add(holder);
    const heartbeat = setInterval(() => dispatcher.heartbeat(decision.lease.id), 60_000);
    heartbeat.unref?.();
    try {
      return await opsContext.run({ ...context, heldRuntimes: [...(context.heldRuntimes ?? []), runtimeId] }, run);
    } finally {
      clearInterval(heartbeat);
      inlineHolders.delete(holder);
      dispatcher.release(decision.lease.id);
      taskService.kick();
    }
  }

  async function status() {
    // The header must not show quota from hours ago: someone looking is a reason to re-read it (TTL 60 s, background).
    void taskService.refreshExecutorProbes(false).catch(() => undefined);
    const [effective, resources, activity] = await Promise.all([mode(), statusTelemetry().catch(() => undefined),
      ownerActivity({ heavyLeaseActive: dispatcher.list().some(lease => lease.class === "heavy") })]);
    const all = taskService.list({ limit: 10_000 });
    const counts = all.reduce<Record<string, number>>((sum, task) => { sum[task.state] = (sum[task.state] ?? 0) + 1; return sum; }, {});
    return {
      runtimeVersion,
      mode: effective,
      schedule: modeState.schedule,
      manual: modeState.manual ?? null,
      limits: modeState.limits,
      ownerActivity: activity,
      tokenlessCalls: callers.recentCalls().slice(-12),
      ownerApps: activity.reasons.length ? activity.reasons : [],
      resources: resources ?? null,
      leases: dispatcher.list(),
      locks: taskService.lockReport(),
      queue: { counts, changes: taskService.stateChanges, active: all.filter(task => !["verified", "failed", "cancelled"].includes(task.state)).length },
      executors: adapters.map(adapter => ({ id: adapter.id, label: adapter.label, tier: adapter.profile.costTier, probe: taskService.probeSnapshot().get(adapter.id) ?? null,
        ledger: ledger.view(adapter.id), coverage: ledger.coverage(adapter.id, adapter.profile.costTier), availability: ledger.availability(adapter.id, adapter.profile.costTier) })),
      ledgerLimits: ledger.limits,
      automationPolicy: ledger.automationPolicy(),
      judge: await judge.settings(),
      ...(process.env.SNARKROUTE_LAUNCHER_TOKEN && !options.adapters ? { autoIntegration: await autoIntegration.view() } : {})
    };
  }

  async function setManualMode(identity: AgentIdentity, next: { mode: ComputerMode | null; until?: string | null; profileId?: ComputerProfileId }): Promise<void> {
    if (!identity.policy.canSetComputerMode) throw new Error("Режим компьютера переключает только владелец.");
    await updateMode(draft => {
      if (next.mode === null) draft.manual = undefined;
      else {
        if (!["owner_busy", "background", "free"].includes(next.mode)) throw new Error("Неизвестный режим.");
        if (next.until && !Number.isFinite(Date.parse(next.until))) throw new Error("until должен быть датой ISO.");
        draft.manual = { mode: next.mode, setAt: new Date().toISOString(), by: identity.id, until: next.until ?? null, ...(next.profileId ? { profileId: next.profileId } : {}) } satisfies ManualMode;
      }
    });
  }

  async function setWatchedApps(identity: AgentIdentity, apps: string[] | null, more: { rules?: Record<string, AppRule>; releaseIdleModels?: boolean } = {}) {
    if (!identity.policy.canSetComputerMode) throw new Error("Список приложений меняет только владелец.");
    await updateMode(draft => {
      draft.ownerApps = apps ? [...apps] : defaultComputerModeState().ownerApps;
      draft.ownerAppsCustomized = apps !== null;
      if (more.rules || apps === null) draft.appRules = more.rules ?? {};
      if (more.releaseIdleModels !== undefined) draft.releaseIdleModels = more.releaseIdleModels;
    });
  }

  /** What the profile would change right now. Nothing is switched, reserved or unloaded. */
  async function previewComputerProfile(identity: AgentIdentity, id: ComputerProfileId, settings?: ProfileSettings) {
    if (!identity.policy.canSetComputerMode) throw new Error("Режим компьютера переключает только владелец.");
    const draft = structuredClone(modeState), preset = COMPUTER_PROFILES[id];
    if (settings) draft.profiles = { ...draft.profiles, [id]: { minutes: settings.minutes, ...sanitizeLimits(settings) } };
    draft.manual = { mode: preset.mode, profileId: id, setAt: new Date().toISOString(), by: identity.id };
    const as = effectiveComputerMode(draft), measured = await statusTelemetry();
    const base = { holder: "preview", agentId: "preview", purpose: "Оценка профиля", origin: "agent" as const }, heavyVramMiB = Math.min(8192, Math.round((measured.gpu?.totalMiB ?? 0) / 2));
    const [heavy, light, current, models] = await Promise.all([
      dispatcher.preview({ ...base, class: "heavy", vramMiB: heavyVramMiB, ramMiB: 4096 }, as), dispatcher.preview({ ...base, class: "light", ramMiB: 512 }, as),
      dispatcher.preview({ ...base, class: "heavy", vramMiB: heavyVramMiB, ramMiB: 4096 }), idleModels?.idle(activityMonitor.recent()).catch(() => []) ?? []]);
    const say = (decision: { granted: boolean; reason?: string }) => ({ granted: decision.granted, ...(decision.reason ? { reason: decision.reason } : {}) });
    return { measured, typical: { heavyVramMiB, heavyRamMiB: 4096 }, heavy: say(heavy), light: say(light), heavyNow: say(current),
      running: dispatcher.list().filter(lease => lease.class === "heavy").map(lease => lease.purpose),
      models: models.map(row => ({ id: row.id, label: row.label, models: row.residentModelIds ?? [], vramMiB: Object.values(row.residentVramMiB ?? {}).reduce((sum, size) => sum + size, 0) })), releaseIdleModels: modeState.releaseIdleModels !== false };
  }

  async function setComputerProfile(identity: AgentIdentity, id: ComputerProfileId, input: ProfileSettings) {
    if (!identity.policy.canSetComputerMode) throw new Error("Настройки профиля меняет только владелец.");
    await updateMode(draft => {
      draft.profiles = { ...draft.profiles, [id]: { minutes: input.minutes, ...sanitizeLimits(input) } };
    });
  }

  async function applyComputerProfile(identity: AgentIdentity, id: ComputerProfileId, settings?: ProfileSettings) {
    if (!identity.policy.canSetComputerMode) throw new Error("Режим компьютера переключает только владелец.");
    await updateMode(draft => {
      if (settings) draft.profiles = { ...draft.profiles, [id]: { minutes: settings.minutes, ...sanitizeLimits(settings) } };
      const profile = computeProfiles(draft).find(item => item.id === id);
      if (!profile) throw new Error("Неизвестный профиль.");
      const now = Date.now();
      const until = profile.settings.minutes ? new Date(now + profile.settings.minutes * 60_000).toISOString() : null;
      draft.manual = { mode: profile.mode, profileId: profile.id, by: identity.id, setAt: new Date(now).toISOString(), until };
    });
  }

  async function setSchedule(identity: AgentIdentity, rules: ScheduleRule[]): Promise<void> {
    if (!identity.policy.canSetComputerMode) throw new Error("Расписание задаёт только владелец.");
    if (!Array.isArray(rules) || rules.length > 50) throw new Error("Нужен список правил (не больше 50).");
    for (const rule of rules) { const problem = validateScheduleRule(rule); if (problem) throw new Error(`Правило ${rule.id ?? "?"}: ${problem}`); }
    await updateMode(draft => {
      draft.schedule = rules.map(rule => ({ id: rule.id, days: [...new Set(rule.days)].sort(), from: rule.from, to: rule.to, mode: rule.mode, ...(rule.label ? { label: rule.label.slice(0, 80) } : {}) }));
    });
  }

  async function setLimits(identity: AgentIdentity, limits: Partial<Record<ComputerMode, Partial<ModeLimits>>>): Promise<void> {
    if (!identity.policy.canSetComputerMode) throw new Error("Пределы режимов задаёт только владелец.");
    await updateMode(draft => {
      for (const key of Object.keys(limits) as ComputerMode[]) {
        if (!(key in draft.limits)) continue;
        draft.limits[key] = { ...draft.limits[key], ...sanitizeLimits(limits[key] ?? {}) };
      }
    });
  }

  function close(): void { scheduler.close(); clearInterval(sampler); clearInterval(appPidTimer); activityMonitor.stop(); secretary.close(); telegram.stop(); taskService.close(); buzha.close(); void buzhaTools.close(); }

  toolCatalog = catalog;
  const instance = { apiUrl, callers, scheduler, ownerGrants, money, providerSpend, knowledge, store, registry, ledger, locks, dispatcher, tasks: taskService, integration, advanced, judge, goals, secretary, telegram, mail, work, catalog, adapters, buzha, mode, status, setManualMode, setWatchedApps, previewComputerProfile, idleModelReleases: () => idleModels?.releases() ?? releasedModels, setComputerProfile, applyComputerProfile, setSchedule, setLimits, acquireAgentLease, releaseAgentLease, withRuntimeLease, close,
    modeState: () => modeState, autoIntegration };
  self = instance;
  return instance;
}

export class ResourceLeaseDeniedError extends Error {
  readonly code = "RESOURCE_LEASE_DENIED";
  readonly retryable = true;
  readonly details: Record<string, unknown>;
  constructor(message: string, readonly waitFor: "window" | "resources", runtimeId: string) {
    super(message);
    this.name = "ResourceLeaseDeniedError";
    this.details = { origin: "snarkroute", runtime: runtimeId, waitFor };
  }
}

let instance: Promise<AgentOps> | undefined;

/** pid → agent id for processes started outside the queue for an agent (PersonaCore runs). */
const agentProcesses = new Map<number, string>();
export function registerAgentProcess(pid: number | undefined, agentId: string): void { if (pid) agentProcesses.set(pid, agentId); }
export function unregisterAgentProcess(pid: number | undefined): void { if (pid) agentProcesses.delete(pid); }

export function startAgentOps(options?: Parameters<typeof createAgentOps>[0]): Promise<AgentOps> {
  if (!instance) {
    const startedAt = new Date().toISOString();
    startup = { state: "loading", startedAt, stages: {} };
    const finished = (state: "ready" | "failed", error?: string) => {
      startup = { state, startedAt, finishedAt: new Date().toISOString(), stages: startupStages ?? {}, ...(error ? { error } : {}) };
      (state === "failed" || startupSlow(startup) ? console.warn : console.info)(startupLine(startup));
    };
    instance = createAgentOps(options).then(ops => { finished("ready"); return ops; },
      error => { finished("failed", error instanceof Error ? error.message : String(error)); throw error; });
  }
  return instance;
}

export function agentOpsInstance(): Promise<AgentOps> | undefined { return instance; }

/** For tests that build several servers in one process. */
export function resetAgentOpsInstance(): void {
  void instance?.then(ops => ops.close()).catch(() => undefined);
  instance = undefined;
  startup = undefined;
  startupStages = undefined;
}

/**
 * The standard local-runtime paths (FLUX.3, Qwen edit, local LLMs, H3, upscale)
 * call this around their GPU work. Without a running agent-ops layer (unit
 * tests) it falls back to the previous admission check.
 */
export async function withLocalRuntimeLease<T>(runtimeId: string, modelId: string | undefined, run: () => Promise<T>): Promise<T> {
  const ops = instance ? await instance.catch(() => undefined) : undefined;
  if (!ops) {
    const { assertLocalRuntimeAdmission } = await import("../services/local-runtime-supervisor");
    await assertLocalRuntimeAdmission(runtimeId, modelId);
    return run();
  }
  return ops.withRuntimeLease(runtimeId, modelId, run);
}

/**
 * Environment for an agent SnarkRoute starts through its regular launch paths:
 * who it is, the short brief, where the catalog is, and a token that makes its
 * HTTP calls count as that agent (agent policy, not the owner's).
 */
export async function agentOpsLaunchEnv(kind: "persona" | "app", id: string, label: string): Promise<Record<string, string>> {
  const ops = instance ? await instance.catch(() => undefined) : undefined;
  if (!ops) return {};
  const identity = kind === "persona" ? ops.registry.persona(id) : ops.registry.app(id, label);
  return {
    SNARKROUTE_AGENT_ID: identity.id,
    SNARKROUTE_AGENT_TOKEN: ops.registry.issueAgentToken(identity, 7 * 24 * 60 * 60_000),
    SNARKROUTE_API_URL: ops.apiUrl,
    SNARKROUTE_AGENT_BRIEF: agentBrief(identity, { apiUrl: ops.apiUrl })
  };
}

function sanitizeLimits(value: Partial<ModeLimits>): Partial<ModeLimits> {
  const out: Partial<ModeLimits> = {};
  if (typeof value.heavy === "boolean") out.heavy = value.heavy;
  for (const key of ["maxHeavy", "maxLight", "reserveVramMiB", "reserveRamMiB", "reserveCpuPercent"] as const) {
    const number = Number(value[key]);
    if (value[key] !== undefined && Number.isFinite(number) && number >= 0) out[key] = Math.round(key === "reserveCpuPercent" ? Math.min(95, number) : number);
  }
  return out;
}

function defaultWorkspaceRoots(directory: string): string[] {
  const configured = process.env.AGENT_OPS_WORKSPACE_ROOTS?.split(";").map(item => item.trim()).filter(Boolean);
  if (configured?.length) return configured;
  return [join(directory, "sandbox"), join(directory, "worktrees"), "Y:\\Процесс", "Y:\\Приложения"].filter(path => path.startsWith(directory) || existsSync(path));
}

function tokenSecret(directory: string): Buffer {
  const file = join(directory, "secret.key");
  try { return Buffer.from(readFileSync(file, "utf8").trim(), "base64"); }
  catch {
    const secret = randomBytes(32);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, secret.toString("base64"), { encoding: "utf8", mode: 0o600 });
    return secret;
  }
}

/** The existing semantic router picks the model; only a local tier result counts for the local executor. */
async function pickLocalTextModel(prompt: string, preferred?: string): Promise<LocalTextModel | undefined> {
  const [{ loadLiveModelCatalogV1 }, { modelOptionsForNodeV1 }, { selectSemanticModelOptionV1 }, registry] = await Promise.all([
    import("../routes/models"), import("../services/model-catalog-v1"), import("../services/semantic-model-selection"), import("../services/local-runtime-registry")
  ]);
  const options = modelOptionsForNodeV1("ai.text", await loadLiveModelCatalogV1("ai.text"));
  const preferredOptions = preferred ? options.filter(option => `${option.id} ${option.displayName}`.toLowerCase().includes(preferred.toLowerCase())) : [];
  const result = await selectSemanticModelOptionV1(preferredOptions.length ? preferredOptions : options, { nodeType: "ai.text", prompt, routingPolicy: { allowPaid: false, subscriptionModels: "exclude", localModels: "allow" } });
  if (result.status !== "ok" || result.selectedProvider !== "local_openai" || !result.selectedProviderModelId) return undefined;
  const option = result.models.find(model => model.id === result.selectedModelId);
  const runtime = registry.listRegisteredLocalRuntimes().find(item => item.modelIds.includes(result.selectedProviderModelId!)) ;
  const contextTokens = Number((option?.metadata as Record<string, unknown> | undefined)?.contextLength ?? 8192);
  return { provider: "local_openai", providerModelId: result.selectedProviderModelId, displayName: option?.displayName ?? result.selectedProviderModelId,
    runtimeId: runtime?.id ?? "ollama", contextTokens: Number.isFinite(contextTokens) ? contextTokens : 8192 };
}

/** D-17 rung 1: Workshop tools, services and agents whose description shares words with the task. Hints, not orders. */
export function toolHintText(entries: Array<{ id: string; kind: string; title: string; summary: string }>, text: string): string | undefined {
  const tokens = (value: string) => value.toLowerCase().match(/[a-zа-яё][a-zа-яё0-9_-]{3,}/g) ?? [];
  const words = new Set(tokens(text));
  const scored = entries.filter(entry => entry.kind !== "executor" && entry.kind !== "model_group")
    .map(entry => ({ entry, score: new Set(tokens(`${entry.id} ${entry.title} ${entry.summary}`).filter(word => words.has(word))).size }))
    .filter(item => item.score >= 2).sort((a, b) => b.score - a.score).slice(0, 5);
  if (!scored.length) return undefined;
  return `Инструменты Мастерской, которые могут решить задачу без модели или ускорить её (каталог agent_capabilities; подсказка, не указание):\n${scored.map(({ entry }) => `- ${entry.id}: ${entry.title} — ${entry.summary.slice(0, 200)}`).join("\n")}`;
}

/**
 * D-17 rungs 3–4: advisers ranked by the existing semantic model selection over the shared catalog. The selector goes
 * subscription → free → paid; a chosen family is removed before the next pick, so the list holds different families.
 */
async function listAdvisorModels(prompt: string, mode: "council" | "top"): Promise<AdvisorModel[]> {
  const [{ loadLiveModelCatalogV1 }, { modelOptionsForNodeV1 }, { selectSemanticModelOptionV1 }, { modelCostTier }] = await Promise.all([
    import("../routes/models"), import("../services/model-catalog-v1"), import("../services/semantic-model-selection"), import("../services/model-routing-policy")
  ]);
  let options = modelOptionsForNodeV1("ai.text", await loadLiveModelCatalogV1("ai.text"));
  const familyOf = (option: { id: string; displayName: string }) => modelFamily("", `${option.id} ${option.displayName}`);
  const out: AdvisorModel[] = [];
  for (let pick = 0; pick < (mode === "top" ? 3 : 6) && options.length; pick += 1) {
    const result = await selectSemanticModelOptionV1(options, { nodeType: "ai.text", prompt, preferences: { quality: "high", reasoning: "high" },
      routingPolicy: { allowPaid: true, localModels: "exclude", subscriptionModels: "allow" } });
    const option = result.models.find(model => model.id === result.selectedModelId);
    if (result.status !== "ok" || !option || !result.selectedProvider || !result.selectedProviderModelId) break;
    const route = option.providerRoutes?.find(entry => entry.provider === result.selectedProvider && entry.providerModelId === result.selectedProviderModelId);
    // The catalog carries no text prices; the providers' own fresh price lists do (13.11.2026).
    const pricing = route?.pricing ?? option.pricing ?? await providerPrices.textPrice(result.selectedProvider, result.selectedProviderModelId);
    const tier = modelCostTier(result.selectedProvider, result.selectedProviderModelId, { ...(option.metadata ?? {}), ...(route?.metadata ?? {}) }, pricing, route?.outputTypes ?? option.outputTypes);
    const family = familyOf(option);
    if (tier !== "local") out.push({ provider: result.selectedProvider, providerModelId: result.selectedProviderModelId, displayName: option.displayName, family,
      tier: tier === "subscription" ? "subscription" : tier === "free" ? "free" : "paid",
      ...(tier === "paid_or_unknown" ? { estimateUsd: estimateTextCostUsd(pricing, Math.ceil(prompt.length / 3) + 2500, 1200) } : {}) });
    options = options.filter(item => familyOf(item) !== family);
  }
  return out;
}

/**
 * D-18: Goldfish reviewers from the shared catalog when no subscription is usable. Same semantic selector as the
 * ladder's advisers, without subscriptions and local models, one family at a time; models the owner hid are left out.
 */
const REVIEWER_CONTEXT = 100_000;
export async function listApiReviewerModels(spendable: (provider: string) => Promise<boolean> = async () => true): Promise<ApiReviewerModel[]> {
  const [{ loadLiveModelCatalogV1 }, { modelOptionsForNodeV1 }, { selectSemanticModelOptionV1 }, { modelCostTier }, exposure] = await Promise.all([
    import("../routes/models"), import("../services/model-catalog-v1"), import("../services/semantic-model-selection"), import("../services/model-routing-policy"), import("../services/model-exposure")
  ]);
  const policy = await exposure.readModelExposurePolicy();
  let options = modelOptionsForNodeV1("ai.text", await loadLiveModelCatalogV1("ai.text"))
    .filter(option => !exposure.modelExposureBlock(policy, { provider: option.provider, providerModelId: option.providerModelId, id: option.id, metadata: option.metadata as Record<string, unknown> | undefined }));
  const familyOf = (option: { id: string; displayName: string }) => modelFamily("", `${option.id} ${option.displayName}`);
  const out: ApiReviewerModel[] = [];
  // Small windows are left out before the picks: they are many, and the number of picks is limited.
  options = options.filter(option => { const known = Number(option.metadata?.contextLength ?? option.metadata?.context_length); return !(known > 0 && known < REVIEWER_CONTEXT); });
  for (let pick = 0, guard = 0; pick < 20 && options.length && guard < 80; guard += 1) {
    const result = await selectSemanticModelOptionV1(options, { nodeType: "ai.text", prompt: "Independent design and code review: find blockers, answer strict JSON.", preferences: { quality: "high", reasoning: "high" },
      routingPolicy: { allowPaid: true, localModels: "exclude", subscriptionModels: "exclude" } });
    const option = result.models.find(model => model.id === result.selectedModelId);
    if (result.status !== "ok" || !option || !result.selectedProvider || !result.selectedProviderModelId) break;
    const route = option.providerRoutes?.find(entry => entry.provider === result.selectedProvider && entry.providerModelId === result.selectedProviderModelId);
    const metadata = { ...(option.metadata ?? {}), ...(route?.metadata ?? {}) } as Record<string, unknown>, pricing = route?.pricing ?? option.pricing ?? await providerPrices.textPrice(result.selectedProvider, result.selectedProviderModelId);
    const tier = modelCostTier(result.selectedProvider, result.selectedProviderModelId, metadata, pricing, route?.outputTypes ?? option.outputTypes);
    const family = familyOf(option), context = Number(metadata.contextLength ?? metadata.context_length ?? 128_000);
    // A small model must not use up the only place of its family.
    if (context < REVIEWER_CONTEXT) { options = options.filter(item => item.id !== option.id); continue; }
    // A paid route without a fresh price or without the owner's weekly limit is dropped alone: the same model through
    // another provider (Polza, OpenRouter) may still be payable, so the family stays available.
    if (tier !== "free" && (tier !== "paid_or_unknown" || !pricing || !(await spendable(result.selectedProvider)))) { options = options.filter(item => item.id !== option.id); continue; }
    out.push({ provider: result.selectedProvider, providerModelId: result.selectedProviderModelId, displayName: option.displayName, family,
      tier: tier === "free" ? "free" : "paid", contextTokens: Number.isFinite(context) && context > 0 ? context : 128_000, ...(pricing ? { pricing: pricing as ApiReviewerModel["pricing"] } : {}) });
    options = options.filter(item => familyOf(item) !== family); pick += 1;
  }
  // 13.11.2026 dry run: after Gemini and GPT-4o the selector offered a role-play Llama 8B, Aion, Ernie and Claude Fable at
  // $0.70 a review. Weak reviewers invent blockers, an expensive one eats the weekly limit in two rounds. Keep known
  // model families, no role-play models, at most $0.30 for a full design review, cheapest first.
  const fullReview = "x".repeat(150_000);
  const cost = (model: ApiReviewerModel) => model.tier === "free" ? 0 : reviewCostUsd(model, fullReview) ?? Number.POSITIVE_INFINITY;
  const small = (id: string) => { const size = /(?:^|[-_/:])(\d{1,3}(?:\.\d+)?)b(?:[-_:.]|$)/i.exec(id); return Boolean(size && Number(size[1]) < 30); };
  // 23.12.2026: a new price list put microsoft/phi-4 (16k tokens) first and every review failed. A reviewer must hold a whole review.
  return out.filter(model => model.contextTokens >= REVIEWER_CONTEXT && !/(^|[-_/])phi-?\d/i.test(model.providerModelId) && !model.family.startsWith("other:") && !/(^|[-_/.])rp([-_.]|$)|roleplay/i.test(model.providerModelId) && !small(model.providerModelId) && cost(model) <= 0.3)
    .sort((a, b) => cost(a) - cost(b));
}

/**
 * api_free executor (docs/designs/api-executors.md §2.5): every free text route of the shared catalog, priced by the
 * providers' own fresh price lists, without models the owner hid. 20.11.2026: the reviewer selection above returned no
 * free model at all — its 80 picks were spent dropping paid models one by one — so free routes are found first here.
 * No role-play models, none under 30B, no meta-routers; known families first, then larger context.
 */
export async function listFreeApiModels(): Promise<ApiReviewerModel[]> {
  const [{ loadLiveModelCatalogV1 }, { modelOptionsForNodeV1 }, { modelCostTier }, exposure] = await Promise.all([
    import("../routes/models"), import("../services/model-catalog-v1"), import("../services/model-routing-policy"), import("../services/model-exposure")
  ]);
  const policy = await exposure.readModelExposurePolicy();
  const small = (id: string) => { const size = /(?:^|[-_/:])(\d{1,3}(?:\.\d+)?)b(?:[-_:.]|$)/i.exec(id); return Boolean(size && Number(size[1]) < 30); };
  const out: ApiReviewerModel[] = [], seen = new Set<string>();
  for (const option of modelOptionsForNodeV1("ai.text", await loadLiveModelCatalogV1("ai.text"))) {
    for (const route of option.providerRoutes?.length ? option.providerRoutes : [{ provider: option.provider, providerModelId: option.providerModelId } as NonNullable<typeof option.providerRoutes>[number]]) {
      if (!route.provider || !route.providerModelId || seen.has(`${route.provider}/${route.providerModelId}`)) continue;
      const metadata = { ...(option.metadata ?? {}), ...(route.metadata ?? {}) } as Record<string, unknown>;
      if (exposure.modelExposureBlock(policy, { provider: route.provider, providerModelId: route.providerModelId, id: option.id, metadata })) continue;
      const pricing = route.pricing ?? option.pricing ?? await providerPrices.textPrice(route.provider, route.providerModelId, { allowFree: true });
      if (modelCostTier(route.provider, route.providerModelId, metadata, pricing, route.outputTypes ?? option.outputTypes ?? ["text"]) !== "free") continue;
      const family = modelFamily("", `${option.id} ${option.displayName}`), context = Number(metadata.contextLength ?? metadata.context_length ?? 32_000);
      // Unlike reviewers, an executor of an unknown family is allowed: the Acceptor checks its result independently.
      if (/(^|[-_/.])rp([-_.]|$)|roleplay/i.test(route.providerModelId) || small(route.providerModelId) || /^openrouter\/(free|auto)$/.test(route.providerModelId)) continue;
      seen.add(`${route.provider}/${route.providerModelId}`);
      out.push({ provider: route.provider, providerModelId: route.providerModelId, displayName: option.displayName, family, tier: "free", contextTokens: Number.isFinite(context) && context > 0 ? context : 32_000 });
    }
  }
  const known = (model: ApiReviewerModel) => model.family.startsWith("other:") ? 1 : 0;
  return out.sort((a, b) => known(a) - known(b) || b.contextTokens - a.contextTokens || a.providerModelId.localeCompare(b.providerModelId));
}

/** E2: schedules that run elsewhere. Listed, not taken over: each move is its own verified step. */
function observedScheduleSources(): ScheduleSource[] {
  return [
    { id: "agent-ops.queue", title: "Очередь задач, Приёмщик и перепроверки Foreman", owner: "system", cadence: "каждые 2 с", where: "apps/server/src/agent-ops/tasks.ts", kind: "in_process", managedBy: "AgentTaskService.kick" },
    { id: "buzha.recovery", title: "Бужа: восстановление канонического inbox и задач", owner: "app:buzha", cadence: "каждые 3 с", where: "apps/server/src/buzha/service.ts", kind: "in_process", managedBy: "BuzhaAgentService.poll" },
    { id: "pricing.refresh", title: "Обновление цен моделей", owner: "system", cadence: "облачный cron на этом компьютере выключен; локально прайсы обновляет такт pricing.provider-prices раз в 6 ч", where: "apps/server/src/billing/model-pricing-refresh-scheduler.ts", kind: "in_process", managedBy: "model-pricing-refresh-scheduler" },
    { id: "tech-radar", title: "Техрадар: очередь исследований", owner: "system", cadence: "cron радара, сверка раз в минуту", where: "apps/server/src/services/radar.ts", kind: "in_process", managedBy: "radar", plannedMove: "остаётся: совпадение cron по минуте требует собственного минутного шага, общий такт с шагом 60–65 с мог бы пропустить минуту" },
    { id: "chatgpt.buzha", title: "ChatGPT Automations Бужи (ежечасный цикл и ежедневная сводка)", owner: "app:buzha", cadence: "каждый час; ежедневно", where: "ChatGPT → SnarkBridge route buzha", kind: "external", managedBy: "ChatGPT", plannedMove: "E3: только по docs/buzha-schedule-handoff.md со сверкой обеих сторон; локальная копия выключена (localEnabled=false)" },
    { id: "tove.shilo", title: "Шорёк: мотивация Shilo и собственный цикл", owner: "app:tove", cadence: "внутренний цикл приложения", where: "Y:\\Приложения\\Tove", kind: "external", managedBy: "Tove" },
    { id: "factory", title: "Фабрика: поиск и развитие источников дохода", owner: "app:factory", cadence: "внутренний цикл приложения", where: "Y:\\Приложения\\Factory", kind: "external", managedBy: "Factory" },
    { id: "snarkbridge.watchdog", title: "SnarkBridge: сторож, recovery supervisor, event worker", owner: "system", cadence: "постоянно", where: "I:\\SnarkBridge", kind: "external", managedBy: "SnarkBridge" }
  ];
}

/** Every available local text model, so the Goldfish panel can rotate models and families. */
async function listLocalTextModels(): Promise<LocalTextModel[]> {
  const [{ loadLiveModelCatalogV1 }, { modelOptionsForNodeV1 }, registry] = await Promise.all([import("../routes/models"), import("../services/model-catalog-v1"), import("../services/local-runtime-registry")]);
  return modelOptionsForNodeV1("ai.text", await loadLiveModelCatalogV1("ai.text")).filter(option => option.provider === "local_openai" && option.availability.status !== "unavailable").slice(0, 6).map(option => {
    const contextTokens = Number((option.metadata as Record<string, unknown> | undefined)?.contextLength ?? 8192);
    return { provider: "local_openai", providerModelId: option.providerModelId, displayName: option.displayName ?? option.providerModelId,
      runtimeId: registry.listRegisteredLocalRuntimes().find(item => item.modelIds.includes(option.providerModelId))?.id ?? "ollama", contextTokens: Number.isFinite(contextTokens) ? contextTokens : 8192 };
  });
}

/** buzha_free: the free catalog models of api_free (listFreeApiModels: zero provider price, owner-hidden models excluded). */
let freeBuzhaList: { at: number; value: Promise<LocalTextModel[]> } | undefined;
function freeBuzhaModels(): Promise<LocalTextModel[]> {
  if (freeBuzhaList && Date.now() - freeBuzhaList.at <= 10 * 60_000) return freeBuzhaList.value.then(list => freeModelHealth.order(list));
  freeBuzhaList = { at: Date.now(), value: listFreeApiModels().then(models => models.map(model => ({
    provider: model.provider, providerModelId: model.providerModelId, displayName: model.displayName, runtimeId: "", contextTokens: Math.min(model.contextTokens, BUZHA_FREE_CONTEXT) }))).catch(() => []) };
  return freeBuzhaList.value.then(list => freeModelHealth.order(list));
}

async function pickBuzhaTextModel(tier: BuzhaTier, prompt: string): Promise<LocalTextModel | undefined> {
  if (tier === "free") return (await freeBuzhaModels())[0];
  const memory = await buzhaMemory();
  if (tier === "local") return pickLocalTextModel(prompt, memory.model?.startsWith("local_openai:") ? memory.model.slice("local_openai:".length) : process.env.BUZHA_LOCAL_MODEL ?? "qwen");
  const provider = tier === "codex" ? "chatgpt_subscription" : "claude_subscription";
  const { buzhaModels } = await import("../routes/buzha-model-gateway");
  const chosen = chooseBuzhaSubscription(await buzhaModels(), provider, memory.model);
  return chosen ? { provider, providerModelId: chosen.providerModelId, displayName: chosen.name, runtimeId: "subscription", contextTokens: 100000 } : undefined;
}

const modelCatalogProbe = createStatusProbe(async () => {
  const { loadLiveModelCatalogV1 } = await import("../routes/models");
  return loadLiveModelCatalogV1();
}, 60_000, Date.now, 12 * 60 * 60_000);

async function loadModelGroups() {
  const [catalog, exposure] = await Promise.all([modelCatalogProbe.read(), import("../services/model-exposure")]);
  const policy = await exposure.readModelExposurePolicy();
  const entries = exposure.modelExposureEntries(catalog, policy).filter(entry => entry.exposed);
  const checkedAt = new Date(modelCatalogProbe.updatedAt() ?? Date.now()).toISOString();
  const { catalogIssueText, catalogSourceIssues } = await import("../services/provider-catalog-memory"), issues = catalogSourceIssues();
  return exposure.groupModelExposure(entries, policy).map(group => ({
    type: group.type, label: group.label, checkedAt, issue: issues.filter(item => item.types.includes(group.type)).map(catalogIssueText).join(" ") || undefined,
    models: group.providers.flatMap(provider => provider.models.map(model => ({ id: model.id, provider: provider.provider, providerModelId: model.providerModelId, name: model.displayName, local: provider.local, available: model.available })))
  }));
}

async function loadAgentApps() {
  const apps = await import("../services/autonomous-apps");
  const describe: Record<string, { title: string; summary: string; invoke: string }> = {
    tove: { title: "Шорёк (Tove)", summary: "Проактивный агент: цели, намерения, действия. Своё приложение и UI.", invoke: "Мастерская → Агенты; вопросы владельцу только через Секретаря" },
    factory: { title: "Фабрика (Factory)", summary: "Производство цифровых товаров; новые дизайны сначала на одобрение через Секретаря.", invoke: "Мастерская → Агенты" },
    buzha: { title: "Бужа", summary: "Постоянная личность и SQLite; поручения исполняет общая очередь через модели и ограниченные инструменты, принимает общий Приёмщик. Расписания отдельно от доступности UI.", invoke: "buzha_message / buzha_status; Мастерская → Агенты → Бужа" }
  };
  const autonomous = await Promise.all((["tove", "factory", "buzha"] as const).map(async id => {
    const status = await apps.readAutonomousAppStatus(id).catch(() => undefined);
    return { id, ...describe[id], running: status ? status.running : null, state: status?.state, installed: status ? status.state !== "unavailable" || status.running : null };
  }));
  return [
    ...autonomous,
    { id: "secretary", title: "Секретарь", summary: "Единственное окно вопросов к владельцу (Google-таблица).", running: null, installed: true, invoke: "Вопрос владельцу — только через Секретаря" },
    { id: "jabberwock", title: "Jabberwock (маршруты задач)", summary: "Продолжение задач с общей рабочей памятью Supervisor; маршруты jabberwock_*. Память владельца (PersonaCore) здесь не читается — для неё persona_*.", running: null, installed: true, invoke: "jabberwock_* или Мастерская → Агенты" },
    { id: "personacore", title: "PersonaCore («персона»)", summary: "Память владельца о себе (D-05): реестр идей, профиль, каноническая история его текстов и диалогов. Только чтение через SnarkRoute.", running: null, installed: true, invoke: "persona_status, persona_ideas_search, persona_ideas_list, persona_search_history, persona_profile" }
  ];
}

/** Any version of After Effects in the usual Adobe folder. */
async function afterEffectsInstalled(): Promise<boolean | null> {
  const root = join(process.env.ProgramFiles ?? "C:\\Program Files", "Adobe");
  return readdirSync(root).some(name => /^Adobe After Effects/i.test(name) && existsSync(join(root, name, "Support Files")) && readdirSync(join(root, name, "Support Files")).some(file => /^AfterFX.*\.exe$/i.test(file)));
}

export function defaultToolGroups(): ToolGroup[] {
  return [
    { id: "dk-neuro", title: "DK NEURO · 3D-визуализация LLM", summary: "Локальный браузерный режим: демонстрационные трассы (не измеренные активации), WASM/GGUF. Native Bridge и запуск кода на хосте отключены. Мастерская → Инструменты.", cost: "local", resources: "CPU/RAM; WebGL браузера, без выделения CUDA контейнеру", tools: [], installed: async () => (await (await import("../services/dk-neuro-workshop")).dkNeuroStatus()).installed, available: async () => (await (await import("../services/dk-neuro-workshop")).dkNeuroStatus()).running },
    { id: "snarkcompute", title: "SnarkCompute · ModelScope", summary: "Бесплатный облачный CPU; переносимое ядро Image Lab, синтетические операции и OBJ/STL. Избранный файл — только через авторизованный запуск владельца с отдельным согласием. Автовыбор узла в Лаборатории.", cost: "free", resources: "Удалённые 2 CPU / 16 ГиБ RAM, без локальной GPU", tools: ["snarkcompute_status"], place: "cloud", available: async () => false, probe: async () => (await import("../services/snarkcompute-workshop")).snarkcomputeCatalogStatus() },
    { id: "wvy", title: "WVY · Blender 5m", summary: "Локальные редактируемые процедурные сцены Blender из английского текста и последовательных правок; лицензия не указана.", cost: "local", resources: "CPU/RAM; одна сцена одновременно", tools: ["wvy_status","wvy_generate"], installed: "same", available: async () => { const { wvyStatus } = await import("../services/wvy-workshop"); return wvyStatus().installed; } },
    { id: "patchy", title: "Patchy · PSD/PSB", summary: "Изолированное редактирование копий PSD, векторные слои и превью; рабочая папка Y:/Приложения/Patchy-1.45/workspace, без произвольных скриптов.", cost: "local", resources: "CPU/RAM, одно задание одновременно", tools: ["patchy_info", "patchy_help", "patchy_process"], installed: "same", available: async () => { const { patchyStatus } = await import("../services/patchy-workshop"); return patchyStatus().installed; } },
    { id: "designos", title: "Design:OS · Blender", summary: "База знаний Blender, спецификации деталей, диагностика STL/BLEND, фиксированный CPU smoke; без произвольных скриптов.", cost: "local", resources: "CPU/RAM; одна операция одновременно", tools: ["designos_status","designos_knowledge","designos_validate_spec","designos_inspect","designos_smoke"], installed: "same", available: async () => { const { designosStatus } = await import("../services/designos-workshop"); return designosStatus().installed; } },
    { id: "cpp-3d-styles", title: "C++ 3D Styles · стили и анимация", summary: "630 рецептов, поиск, исходники, адаптация и рендер через рабочую среду агента", cost: "local", resources: "CPU/RAM", tools: ["cpp_3d_styles"], installed: "same", available: async () => (await import("../services/cpp-styles")).installed() },
    { id: "blender-workflows", title: "Blender / Unreal · моделирование, WebGL и процедурные миры", summary: "Blender-by-parts: многoагентная сборка и проверка 3D по секциям; Blender-to-web: GLB/Three.js, запекание, оптимизация, проверка в браузере. Общие инструкции и локальные скрипты; Unreal: живой MCP, чтение сцены, безопасное создание/перемещение/удаление тестовых акторов, viewport и поиск инструментов UEAgent/Epic. Статус редактора проверять unreal_status.", cost: "local", resources: "CPU/RAM; тяжёлый рендер только через допуск GPU", tools: ["blender_workflows_status", "blender_workflow_guide", "world_building_status", "world_building_guide", "unreal_status", "unreal_find_tools", "unreal_describe_tool", "unreal_get_current_level", "unreal_find_actors", "unreal_spawn_actor", "unreal_move_actor", "unreal_delete_actor", "unreal_capture_viewport", "unreal_epic_toolsets", "unreal_advanced_catalog", "unreal_call_tool"], installed: "same", available: async () => { const { blenderWorkflowsStatus } = await import("../services/blender-workflows"); const s = blenderWorkflowsStatus(); return s.installed && s.webDependenciesPresent; } },
    { id: "forma", title: "Forma · процедурное 3D", summary: "Локальное моделирование Forma-Pipe: строгая замкнутая геометрия, STL/3MF/GLB/STEP/OBJ, превью; CPU WASM без доступа к произвольным файлам.", cost: "local", resources: "CPU/RAM, одно задание одновременно", tools: ["forma_status","forma_generate"], installed: "same", available: async () => { const { formaStatus } = await import("../services/forma-workshop"); return formaStatus().installed; } },
    { id: "snarksculpt", title: "SnarkSculpt · Blender sculpt", summary: "Скульптинг в Blender на процессоре: геометрические кисти, подгонка формы по силуэтам с нескольких ракурсов; редактируемые BLEND, STL, GLB и превью. Родных кистей скульптинга и зрения модели пока нет.", cost: "local", resources: "процессор, 2 потока; видеокарта не нужна", tools: ["snarksculpt_status", "snarksculpt_run", "snarksculpt_inspect", "snarksculpt_prepare_brush", "snarksculpt_prepare_fit"], installed: "same", available: async () => (await import("../services/snarksculpt-workshop")).snarksculptStatus().installed },
    { id: "anymove", title: "AnyMove · анимация 3D-персонажей", summary: "Анимация персонажей в Blender: импорт GLB со скелетом, захват движения по видео с двух ракурсов, обучение по допуску, применение и экспорт. Видео создаётся только через Model Gateway.", cost: "local", resources: "процессор; для обучения — видеокарта через общий диспетчер; одно задание одновременно", tools: ["anymove_status", "anymove_build_rig", "anymove_reference", "anymove_train", "anymove_capture", "anymove_solve", "anymove_apply"], installed: "same", available: async () => (await (await import("../services/anymove-workshop")).anymoveStatus()).installed },
    { id: "yandex-mail", title: "Яндекс-почта владельца · SnarkBridge", summary: "Личная Яндекс-почта владельца уже подключена через SnarkBridge (IMAP/SMTP, пароль в Windows). Чтение — только по просьбе владельца, отправка — по его прямому указанию. Папка SnarkRouter разбирается в 08:30 и 18:00 МСК, полезное — в утренней сводке. docs/yandex-mail.md", cost: "local", resources: "видеокарта не нужна, только сеть", tools: ["yandex_mail_status", "yandex_mail_folders", "yandex_mail_search", "yandex_mail_read", "yandex_mail_mark", "yandex_mail_move", "yandex_mail_trash", "yandex_mail_draft", "yandex_mail_send"], installed: async () => existsSync((await import("../services/snarkbridge-local")).snarkBridgeConfig().home), available: async () => fetch(`http://127.0.0.1:${localServicePort("snarkbridge_mcp")}/health`, { signal: AbortSignal.timeout(3000) }).then(response => response.ok, () => false) },
    { id: "yue2-studio", title: "YuE2 Studio · музыка", summary: "Локальная студия песен владельца (YuE2 5.5, нативный движок, веса Q8): песни со словами и партитурой, стемы, караоке, каверы, LoRA. Шлюз к её ~356 MCP-инструментам с политикой: чтение свободно, удаление, загрузки, установки, клики по окну и платный OpenRouter закрыты.", cost: "local", resources: "GPU через общий диспетчер: резерв yue2_studio (~12,8 ГБ VRAM) до конца работы Studio", tools: ["yue2_studio_status", "yue2_studio_tools", "yue2_studio_call"], installed: "same", available: async () => { const { readYue2StudioStatus } = await import("../services/yue2-studio"); return (await readYue2StudioStatus()).installed; } },
    { id: "tesseract", title: "Tesseract · редактируемые 3D-сцены", summary: "Локальный CLI: проект, native JSON-правки, PNG и MP4. Без облачной генерации; проекты сохраняются.", cost: "local", resources: "GPU через общий диспетчер; профиль 7 GiB VRAM", tools: ["tesseract_status", "tesseract_project", "tesseract_render"], installed: "same", available: async () => (await tesseractService.status()).installed === true, probe: () => tesseractService.catalogStatus() },
    { id: "acceptor", title: "Приёмщик", summary: "Долговечная приёмка по критериям и независимым доказательствам; продолжение через общую очередь, пауза, отмена, журнал внешних действий. Модельная проверка может ждать ресурсов.", cost: "mixed", resources: "видеокарта не нужна; проверка моделью берёт память через общий диспетчер",
      tools: ["agent_acceptor_inspect", "agent_acceptor_status", "agent_delegate_verify", "agent_delegate_pause", "agent_delegate_resume", "agent_task_effect", "agent_task_amend", "agent_task_context", "agent_foreman_registry"], place: "both", installed: true, available: async () => true },
    { id: "buzha", title: "Бужа · постоянный агент", summary: "Общая очередь, SQLite, Profile 13, рабочая почта Gmail, отдельный Telegram и SMS через существующие инструменты. Новые входящие создают задачи; статус каналов в buzha_status.communications. Telegram требует первого входа. Общий Приёмщик; передача ChatGPT-расписаний отдельно, пока не активна.", cost: "mixed", resources: "видеокарта не нужна; локальная модель берёт память через общий диспетчер", tools: ["buzha_message", "buzha_status", "buzha_task", "buzha_control","buzha_schedule_trigger"], place: "both", installed: true, available: async () => true },
    { id: "agent_ops", title: "Делегирование и ресурсы", summary: "Каталог, поручения исполнителям, резервы GPU/RAM, режим компьютера.", cost: "none", resources: "видеокарта не нужна",
      tools: ["agent_whoami", "agent_capabilities", "usage_status", "agent_capability_detail", "secretary_message", "secretary_reports", "agent_mail_send", "agent_mail_inbox", "agent_mail_ack", "agent_work_registry", "agent_goal_create", "agent_goal_list", "agent_goal_status", "agent_goal_close", "agent_delegate_submit", "agent_delegate_status", "agent_delegate_result", "agent_delegate_cancel", "agent_delegate_list", "agent_resource_acquire", "agent_resource_release", "computer_mode_status"], installed: true, available: async () => true },
    { id: "images", title: "Изображения (FLUX.3, Qwen edit)", summary: "Генерация и точная правка изображений локально через Model Gateway.", cost: "local", resources: "тяжёлая работа на видеокарте, резерв через общий диспетчер; память указана у служб FLUX.3 и Qwen-Image-Edit",
      tools: ["image_generate", "image_job", "image_cancel", "image_view"], installed: async () => { const { localRuntimeInstalled } = await import("../services/local-runtime-installed"); return localRuntimeInstalled("flux3", false) || localRuntimeInstalled("qwen_edit", false); }, available: async () => process.env.FLUX3_NATIVE_ENABLED === "1" || process.env.QWEN_EDIT_ENABLED === "1" ? true : null },
    { id: "local_runtime", title: "Локальные рантаймы", summary: "Память и видеокарта сейчас, разрешение на запуск, запуск и остановка локальных моделей.", cost: "local", resources: "само управление видеокарту не занимает; память указана у каждой службы", tools: ["local_runtime_status", "local_runtime_admission", "local_runtime_start", "local_runtime_stop"], installed: true, available: async () => true },
    { id: "after_effects", title: "After Effects", summary: "Монтаж и анимация видео: управление открытым проектом After Effects через его панель.", cost: "none", resources: "память и видеокарту берёт сам After Effects, заявленных чисел нет", tools: ["ae_list_sessions", "ae_get_project", "ae_run_arbitrary_jsx"],
      installed: afterEffectsInstalled,
      available: async () => { const { aeBridgeService } = await import("../ae-bridge/service"); return aeBridgeService.listSessions().length > 0; } },
    { id: "jabberwock", title: "Маршруты Jabberwock", summary: "Долгие маршруты с супервизором и общей памятью.", cost: "mixed", resources: "локальные шаги берут память через общий диспетчер", tools: ["jabberwock_create_route", "jabberwock_start_route", "jabberwock_get_route_state"], place: "both", installed: true, available: async () => null },
    { id: "cozyclay", title: "CozyClay", summary: "3D-превиз сцены и камеры в браузерной студии.", cost: "none", resources: "видеокарта браузера; заявленных чисел нет", tools: ["cozyclay_status", "cozyclay_inspect", "cozyclay_capture"], installed: async () => { const home = localServiceHome("cozyclay"); return home ? existsSync(home) : null; }, available: async () => null },
    { id: "snarkbrowser", title: "SnarkBrowser · веб-сценарии и совместные вкладки", summary: "Общий Chromium: фоновые сценарии, черновики, сохранённые входы и совместные вкладки. ChatGPT получает подписанный билет через browser_task_open в SnarkBridge без назначения фоновой смены. Права из browser.work_policies, отправка через резерв и независимую сверку.", cost: "local", resources: "Очередь операций Chromium, предел памяти по умолчанию 1,5 ГБ, одна совместная вкладка по умолчанию",
      tools: ["web_read", "snarkbrowser_read", "snarkbrowser_live", "snarkbrowser_sessions", "snarkbrowser_fill", "snarkbrowser_act", "snarkbrowser_status", "snarkbrowser_form", "snarkbrowser_screenshot", "snarkbrowser_dom", "snarkbrowser_links", "snarkbrowser_evaluate", "browser_task_open (SnarkBridge, клиент chatgpt)"],
      installed: true,
      available: async () => { const { snarkBrowser } = await import("../services/snarkbrowser/service"); return snarkBrowser().config.enabled; } },
    { id: "tech_radar", title: "Техрадар", summary: "Исследование публичных репозиториев без запуска чужого кода.", cost: "none", resources: "видеокарта не нужна, только сеть", tools: ["tech_radar_research", "tech_radar_catalog"], place: "both", installed: true, available: async () => true },
    { id: "dk-neuro-bridge", title: "DK NEURO · локальный bridge (пилот)", summary: "Изолированный loopback-only статус/смоук для DK NEURO. Demo/симуляция и измеряемые тензоры должны быть явно маркированы; веса и внешний API не включаются автоматически.", cost: "local", resources: "CPU/RAM; GPU только через общий диспетчер", tools: ["dk_neuro_status"], installed: async () => process.env.DK_NEURO_LOCAL_URL?.trim() ? null : false, available: async () => {
      const endpoint = process.env.DK_NEURO_LOCAL_URL?.trim();
      if (!endpoint || !/^https?:\/\/127\.0\.0\.1(?::\d+)?(?:\/|$)/.test(endpoint)) return false;
      return fetch(new URL("/health", endpoint), { signal: AbortSignal.timeout(1000) }).then(response => response.ok, () => false);
    } },
    { id: "models", title: "Каталог моделей", summary: "Какие модели владелец открыл для других сетей.", cost: "none", resources: "видеокарта не нужна", tools: ["models_list"], installed: true, available: async () => true }
  ];
}
