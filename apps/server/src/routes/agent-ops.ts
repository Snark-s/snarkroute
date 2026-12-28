import { showInExplorer } from "../agent-ops/open-file";
import { linkWork } from "../agent-ops/local-sources";
import { commandTasks, mediaResult, resultChanges, resultDocument, resultFolder } from "../agent-ops/command-view";
import { COMPUTER_PROFILES, computeProfiles, type ComputerProfileId } from "../agent-ops/computer-mode";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { agentOpsInstance, agentOpsStartup, setAgentOpsTextRunner, startAgentOps, type AgentOps } from "../agent-ops";
import { agentBrief, workspaceAllowed } from "../agent-ops/agents";
import { opsContext } from "../agent-ops/context";
import { isModelWorkRequest } from "../agent-ops/caller-process";
import { taskView } from "../agent-ops/task-view";
import { AgentOpsError, normalizeSpec } from "../agent-ops/tasks";
import { executorEconomyLines, executorEconomyReport, executorPerformanceReport, modelPerformanceReport, shadowRoutingAccuracyReport, summarizeExecutorPerformance, taskProgress, WORKSHOP_PERFORMANCE_PERIODS, workshopPerformanceReport, workshopPerformanceTasks, type WorkshopPerformancePeriod } from "../agent-ops/executor-performance";
import { catalogUsage, executorSpend } from "../agent-ops/catalog-usage";
import { readProviderBalances } from "../services/provider-balances";
import type { GoalState } from "../agent-ops/goals";
import { TERMINAL_STATES } from "../agent-ops/types";
import { isLegacyChatgptBrowserTask } from "../agent-ops/chatgpt-shift";
import type { AgentIdentity, AgentTask, FailureClass, TaskEvent, TaskSpec, TaskState } from "../agent-ops/types";
import { SUBSCRIPTION_PROVIDERS } from "../services/model-routing-policy";
import { errorMessage } from "../services/errors";
import { registerBuzhaAgentRoutes } from "./buzha-agent";
import { smsGateway } from "../services/sms-gateway";
import { agentOpsDataDirectory } from "../agent-ops/ledger-instance";
import { registerForemanRoutes } from "./foreman";
import { taskTree } from "../agent-ops/task-tree";
import { componentLabels, coverageList } from "../agent-ops/source-coverage";
import { registerSecretaryDiscussionRoutes } from "./secretary-discussions";
import { goalDiscussionKey, taskDiscussionKey } from "../secretary/discussions";
import { registerAutomationPolicyRoutes } from "./automation-policy";
import { registerAcceptanceJudgeRoutes } from "./acceptance-judge";
import { registerWhiteRabbitRoutes } from "./white-rabbit";
import { registerAdvancedDispatchRoutes } from "./advanced-dispatch";
import { handoffStatus } from "../agent-ops/handoff";
import { DesktopMemoryProfile } from "../agent-ops/desktop-memory-profile";
import type { AppRule } from "../agent-ops/activity";
import { readBridgeResourceProfiles, saveBridgeResourceProfiles } from "../services/snarkbridge-policy";
import { readPassportVersion } from "../agent-ops/passport";
import { routePreviewFor, runWorkshopPreflight } from "../agent-ops/preflight";
import { prepareUnrealProject, selectLiveUnrealProject, unrealWorkshopStatus } from "../services/unreal-projects";
import { unrealGateway } from "../services/unreal-mcp";
import { AgentOpsObservability } from "../agent-ops/observability";

const ROOT = "/api/agent-ops";
const OWNER_SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
const OWNER_CODE_TTL_MS = 2 * 60_000;
/** Shorter than the 3 s the launcher gives to its owner check. */
const LOADING_AFTER_MS = 1500;
const AGENT_TOKEN_TTL_MS = 7 * 24 * 60 * 60_000;

/**
 * Who is calling, by credential only:
 * - `x-snarkroute-agent-token`: an agent or executor token this server signed;
 * - `x-snarkroute-owner-session` (or Bearer `owner.…`): the Workshop owner session;
 * - Bearer SNARKROUTE_LAUNCHER_TOKEN: the launcher acting for the owner;
 * - Bearer SNARKROUTE_MCP_TOKEN + `x-snarkroute-agent: <name>`: an MCP-authenticated agent;
 * - nothing: anonymous, read-only. A missing token never means "owner".
 */
export function resolveHttpIdentity(ops: AgentOps, request: FastifyRequest): AgentIdentity {
  const token = header(request, "x-snarkroute-agent-token");
  if (token) {
    const identity = ops.registry.identityFromToken(token);
    if (!identity) throw new AgentOpsError("BAD_AGENT_TOKEN", "Токен агента недействителен или истёк.", {}, 401);
    return identity;
  }
  const bearer = request.headers.authorization?.startsWith("Bearer ") ? request.headers.authorization.slice(7).trim() : undefined;
  const session = header(request, "x-snarkroute-owner-session") ?? (bearer?.startsWith("owner.") ? bearer : undefined);
  if (session) {
    if (!ops.registry.verifyOwnerSession(session, ownerEpoch(ops))) throw new AgentOpsError("BAD_OWNER_SESSION", "Сессия владельца недействительна или отозвана: войдите через Мастерскую.", {}, 401);
    return ops.registry.owner("workshop");
  }
  if (bearer && sameSecret(bearer, process.env.SNARKROUTE_LAUNCHER_TOKEN)) return ops.registry.owner("launcher");
  const name = header(request, "x-snarkroute-agent");
  if (name && bearer && sameSecret(bearer, process.env.SNARKROUTE_MCP_TOKEN)) return ops.registry.mcpClient(name);
  return ops.registry.anonymous();
}

/**
 * One-time owner login codes: minted only for the launcher (which holds the owner's launcher token),
 * valid for two minutes, redeemed once, stored as hashes and never logged (they travel in a POST body
 * and in the URL fragment, which browsers do not send to servers).
 */
export class OwnerLoginCodes {
  private codes = new Map<string, number>();
  private failures: number[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  issue(): string {
    this.sweep();
    const code = randomBytes(24).toString("base64url");
    this.codes.set(hashCode(code), this.now() + OWNER_CODE_TTL_MS);
    return code;
  }

  redeem(code: string | undefined): boolean {
    this.sweep();
    // A brute-force guard on top of 192-bit codes: at most 10 wrong codes a minute.
    this.failures = this.failures.filter(at => this.now() - at < 60_000);
    if (this.failures.length >= 10) return false;
    const key = code ? hashCode(code) : "";
    const expires = this.codes.get(key);
    this.codes.delete(key);
    if (expires === undefined || expires < this.now()) { this.failures.push(this.now()); return false; }
    return true;
  }

  private sweep(): void { for (const [key, expires] of this.codes) if (expires < this.now()) this.codes.delete(key); }
}

function hashCode(code: string): string { return createHash("sha256").update(code).digest("hex"); }

const ownerEpochs = new WeakMap<object, number>();
export function ownerEpoch(ops: AgentOps): number { return ownerEpochs.get(ops) ?? 0; }

/** The Tasks page polls this view. Keep prompt bodies, raw tools, evidence and logs on the detail route. */
type TaskLink = Pick<AgentTask, "id" | "title" | "state">;
type TaskRelations = { parent?: TaskLink; children: TaskLink[] };

// Build direct links from the readable set before pagination. Never embed specs or other subtrees.
function taskRelations(visible: AgentTask[]) {
  const rows = new Map(visible.map(task => [task.id, task]));
  const links = new Map<string, TaskRelations>();
  const link = ({ id, title, state }: AgentTask): TaskLink => ({ id, title, state });
  function forTask(id: string): TaskRelations {
    let entry = links.get(id);
    if (!entry) links.set(id, entry = { children: [] });
    return entry;
  }
  for (const task of visible) {
    const parent = task.chain.parentTaskId && rows.get(task.chain.parentTaskId);
    if (!parent || parent.id === task.id || parent.chain.rootTaskId !== task.chain.rootTaskId) continue;
    forTask(task.id).parent = link(parent);
    forTask(parent.id).children.push(link(task));
  }
  return forTask;
}

function boardTask(task: AgentTask, relations: TaskRelations) {
  const { id, title, agentId, state, reason, createdAt, updatedAt, finishedAt, archivedAt,
    executor, ownerReason, resourceOrigin, nextStep, workdir, result, spec } = task;
  return {
    id, title, agentId, state, reason, createdAt, updatedAt, finishedAt, archivedAt, executor,
    ownerReason, resourceOrigin, nextStep, workdir, priority: task.priority, nextAttemptAt: task.nextAttemptAt, pauseRequestedAt: task.pauseRequestedAt, lastProgress: taskProgress(task), lastSignal: task.attempts.at(-1)?.lastSignal,
    view: taskView(task), integration: task.integration ? { state: task.integration.state, running: task.integration.running } : undefined,
    handoff: spec.dispatch==="manual" ? {dispatches:(task.handoff?.dispatches??[]).slice(-1).map(({state,acceptedAt,executor,model})=>({state,acceptedAt,executor,model}))} : undefined,
    handoffStatus: spec.dispatch === "manual" ? handoffStatus(task) : undefined,
    clientBound: Boolean(task.callerExecution || isLegacyChatgptBrowserTask(task)),
    reviewRetryAt: state === "awaiting_verification" && task.reviewPending && task.waiting?.reason === "executor" ? task.nextAttemptAt : undefined,
    scheduleJobId: task.scheduleJobId, source: spec.handoff?.card?.source,
    spec: { goalId: spec.goalId, dispatch: spec.dispatch,
      inputs: spec.inputs?.filter(input => input === "requested-by:owner") },
    chain: { parentTaskId: relations.parent?.id }, relations,
    attempts: task.attempts.map(({ executor, model, startedAt, outcome, resourceWait, budgetContinued }) =>
      ({ executor, model, startedAt, outcome, resourceWait, budgetContinued })),
    reviews: task.reviews?.map(({ id, at, decision, reviewer, reason }, i, rows) =>
      ({ id, at, decision, reviewer, reason: i === rows.length - 1 ? reason : undefined })),
    foreman: task.foreman && { ownerAcceptance: task.foreman.ownerAcceptance },
    ownerReviewHistory: task.ownerReviewHistory,
    result: result && { summary: result.summary, branch: result.branch, changedFiles: result.changedFiles,
      checks: result.checks?.map(({ ok, detail, check }) => ({ ok, detail, check: { type: check.type,
        path: "path" in check ? check.path : undefined, command: "command" in check ? check.command : undefined } })) },
  };
}

function taskSummary(ops: AgentOps, task: ReturnType<AgentOps["tasks"]["requireReadable"]>) {
  return { id: task.id, view: taskView(task), projectId: task.spec.projectId, title: task.title, state: task.state, reason: task.reason, executor: task.executor, agentId: task.agentId, archivedAt: task.archivedAt,
        clientBound: Boolean(task.callerExecution || isLegacyChatgptBrowserTask(task)),
        priority: task.priority, resourceOrigin: ops.tasks.resourceOriginForTask(task.id), depth: task.chain.depth, createdAt: task.createdAt, updatedAt: task.updatedAt, workdir: task.workdir, attempts: task.attempts.length,
        nextStep: task.nextStep, nextAttemptAt: task.nextAttemptAt, lastProgress: taskProgress(task), executorState: ops.tasks.executorState(task), lastSignal: task.attempts.at(-1)?.lastSignal, lastDecision: task.reviews?.at(-1), criteria: task.contract?.criteria,
        routing: task.routing, actualModel: task.attempts.at(-1)?.model, actualProvider: task.attempts.at(-1)?.provider,
        launchMethod: task.executor === "jabberwock" ? "Jabberwock · scoped workspace tools · Model Gateway" : task.executor,
        // D-28: the owner-facing dispatch status and the last dispatch (executor, model, effort, receipt).
        handoff: { status: handoffStatus(task), manual: task.spec.dispatch === "manual", last: task.handoff?.dispatches.at(-1) ?? null },
        chainBudget: ops.tasks.chainBudget(task.chain.rootTaskId), taskBudget: ops.tasks.budgetUsage(task) };
}

/** A wait can only be timed from the whole journal of a task; the usual reading keeps its last 200 events. */
const FULL_JOURNAL = 50_000;

export function registerAgentOpsRoutes(app: FastifyInstance, options: {
  ops?: Promise<AgentOps>;
  codes?: OwnerLoginCodes;
  loadingAfterMs?: number;
  openFolder?: (path: string) => void;
  projectCatalog?: import("../libraries/project-sources").ProjectCatalog;
  performanceProjects?: () => Promise<{ projects: Array<{ path: string; title: string; id?: string }> }>;
} = {}): void {
  const ready = options.ops ?? startAgentOps({ apiUrl: `http://127.0.0.1:${process.env.SNARKROUTE_API_PORT_FOR_AGENTS ?? "4317"}` });
  ready.catch(error => app.log.error({ err: error }, "agent-ops failed to start"));
  registerBuzhaAgentRoutes(app, ready);
  registerForemanRoutes(app, ready, resolveHttpIdentity);
  app.addHook("onClose", async () => { (await ready.catch(() => undefined))?.close(); });

  // Every SnarkRoute call carrying an agent token runs as that agent: its model and GPU work is
  // dispatched as background agent work, whatever endpoint it uses (routes, Model Gateway, tools).
  app.addHook("onRequest", (request, reply, done) => {
    const token = header(request, "x-snarkroute-agent-token");
    const ops = options.ops ?? agentOpsInstance();
    if (!ops) { done(); return; }
    if (!token) {
      // Tokenless model/GPU work is attributed by the calling process, never by headers; internal
      // calls (app.inject inside a task) already carry their context.
      const socket = request.raw.socket;
      if (opsContext.getStore() || !isModelWorkRequest(request.method, request.url) || !socket?.remotePort || !socket.localPort) { done(); return; }
      void ops.then(async instance => {
        const attribution = await instance.callers.attribute(socket.remotePort!, socket.localPort!);
        instance.callers.note(request.url.split("?")[0], attribution);
        if (attribution.kind === "agent") opsContext.run({ origin: "agent", agentId: attribution.agentId }, done);
        else if (attribution.kind === "interactive") opsContext.run({ origin: "owner", agentId: `interactive:${attribution.client}` }, done);
        // Unknown caller: treated as background work, the conservative side.
        else opsContext.run({ origin: "agent", agentId: "unidentified" }, done);
      }, () => done());
      return;
    }
    void ops.then(instance => {
      const identity = instance.registry.identityFromToken(token);
      if (!identity) { void reply.code(401).send({ ok: false, code: "BAD_AGENT_TOKEN", error: "Токен агента недействителен или истёк." }); return; }
      opsContext.run({ origin: "agent", agentId: identity.id, ...(identity.taskId ? { taskId: identity.taskId, resourceOrigin: instance.tasks.resourceOriginForTask(identity.taskId) } : {}) }, done);
    }, () => done());
  });

  // Local text through the regular route executor: routing policy, admission and ledger stay authoritative.
  setAgentOpsTextRunner(async (model, prompt, signal, options) => {
    const subscription = SUBSCRIPTION_PROVIDERS.has(model.provider);
    const response = await app.inject({ method: "POST", url: "/api/routes/run", signal: AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]), payload: { route: {
      routeVersion: "0.1", route: { id: `agent-ops-${randomUUID()}`, title: options?.title ?? "Agent ops · text", author: { name: "SnarkRoute" } },
      nodes: [{ id: "answer", type: "ai.text", params: { model: model.providerModelId, providerModelId: model.providerModelId, executionProvider: model.provider,
        promptBase64: Buffer.from(prompt, "utf8").toString("base64"), max_tokens: options?.maxTokens ?? 2048,
        // D-17: paid only when the ladder asked for it after reserving the provider's weekly limit (provider-spend).
        routingPolicy: { allowPaid: options?.allowPaid === true, subscriptionModels: subscription ? "allow" : "exclude" } } }], edges: []
    } } });
    const result = response.json() as Record<string, any>;
    const node = result.nodeResults?.answer ?? {};
    const text = node.output?.text;
    if (response.statusCode !== 200 || result.status !== "succeeded" || typeof text !== "string") return { ok: false, error: errorMessage(node.error ?? result.error ?? `HTTP ${response.statusCode}`), errorCode: node.errorDetails?.code ?? node.errorCode };
    const cost = typeof node.actualProviderCost === "number" && Number.isFinite(node.actualProviderCost) && node.actualProviderCost >= 0 ? node.actualProviderCost : undefined;
    const currency = String(node.actualProviderCostCurrency ?? "USD").toUpperCase();
    const costUsd = cost === undefined ? undefined : currency === "USD" ? cost : currency === "RUB" ? cost / 100 : undefined;
    return { ok: true, text, ...(costUsd !== undefined ? { costUsd } : {}), usage: node.output?.actualUsage ?? undefined, actualModel: node.output?.model ?? node.provenance?.model ?? model.providerModelId, actualProvider: node.provenance?.provider ?? model.provider, runId: result.runId, sessionId: node.output?.sessionId };
  });

  /**
   * A page only wants to know the state, so it soon hears that the dispatcher is still starting. Agents and every change
   * wait for the start as before: a refusal would cut a running executor off from its task.
   */
  const dispatcherFor = async (request: FastifyRequest): Promise<AgentOps> => {
    if (request.method !== "GET" || header(request, "x-snarkroute-agent-token") || header(request, "x-snarkroute-agent")) return ready;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>(done => { timer = setTimeout(() => done(undefined), options.loadingAfterMs ?? LOADING_AFTER_MS); });
    const ops = await Promise.race([ready, late]).finally(() => clearTimeout(timer));
    if (ops) return ops;
    const boot = agentOpsStartup();
    throw new AgentOpsError("AGENT_OPS_LOADING", "Диспетчер загружается.", { startedAt: boot?.startedAt }, 503);
  };

  const handle = (fn: (ops: AgentOps, identity: AgentIdentity, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const ops = await dispatcherFor(request);
        return await fn(ops, resolveHttpIdentity(ops, request), request, reply);
      } catch (error) {
        if (error instanceof AgentOpsError) return reply.code(error.status).send({ ok: false, code: error.code, error: error.message, details: error.details });
        return reply.code(400).send({ ok: false, error: errorMessage(error) });
      }
    };
  registerSecretaryDiscussionRoutes(app, handle);
  registerAutomationPolicyRoutes(app, handle);
  registerAcceptanceJudgeRoutes(app, handle);
  const ownerOnly = (identity: AgentIdentity, what: string) => {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", `${what}: только владелец (сессия Мастерской).`, { identity: identity.id }, identity.kind === "anonymous" ? 401 : 403);
  };
  registerWhiteRabbitRoutes(app, handle, ownerOnly);
  // DK NEURO live telemetry: owner-only, read-only projection of the real task ledger.
  app.get(`${ROOT}/dk-neuro/snapshot`, handle(async (ops, identity, _request, reply) => {
    ownerOnly(identity, "DK NEURO telemetry");
    reply.header("Cache-Control", "no-store");
    const { projectSnapshot } = await import("../agent-ops/dk-neuro-telemetry");
    return projectSnapshot(ops.tasks.list({ limit: 1000 }).filter(task => ops.tasks.canRead(task, identity)));
  }));
  app.get(`${ROOT}/dk-neuro/tasks/:id`, handle(async (ops, identity, request, reply) => {
    ownerOnly(identity, "DK NEURO replay");
    reply.header("Cache-Control", "no-store");
    const { projectTask, projectEvents } = await import("../agent-ops/dk-neuro-telemetry");
    const task = ops.tasks.requireReadable((request.params as { id: string }).id, identity);
    return { ok:true, task:projectTask(task), events:projectEvents(await ops.tasks.events(task.id)) };
  }));
  app.get(`${ROOT}/unreal`, handle(async (_ops, identity) => {
    ownerOnly(identity, "Unreal Engine");
    return { ok: true, ...await unrealWorkshopStatus() };
  }));
  app.post(`${ROOT}/unreal/prepare`, handle(async (_ops, identity, request) => {
    ownerOnly(identity, "Подготовка Unreal проекта");
    const path = (request.body as { path?: unknown } | undefined)?.path;
    if (typeof path !== "string") throw new Error("Укажи путь к .uproject");
    return { ok: true, ...await prepareUnrealProject(path) };
  }));
  app.post(`${ROOT}/unreal/select`, handle(async (_ops, identity, request) => {
    ownerOnly(identity, "Разрешение Unreal проекта");
    const project = (request.body as { project?: unknown } | undefined)?.project;
    if (typeof project !== "string" || project.length > 1024 || !/^[A-Za-z]:[\\/]/.test(project)) throw new Error("Укажи полный путь к проекту");
    return { ok: true, ...await selectLiveUnrealProject(project) };
  }));
  app.post(`${ROOT}/unreal/revoke`, handle(async (_ops, identity) => {
    ownerOnly(identity, "Отзыв доступа Unreal");
    return { ok: true, ...unrealGateway.revokeProject() };
  }));
  registerAdvancedDispatchRoutes(app, handle, ownerOnly, options.projectCatalog, options.openFolder, options.openFolder);
  const identified = (identity: AgentIdentity) => {
    if (identity.kind === "anonymous") throw new AgentOpsError("IDENTITY_REQUIRED", "Нужна идентификация: токен агента (x-snarkroute-agent-token) или сессия Мастерской.", {}, 401);
  };

  const codes = options.codes ?? new OwnerLoginCodes();
  void ready.then(async ops => { ownerEpochs.set(ops, (await ops.store.readState<{ epoch?: number }>("owner-sessions", {})).epoch ?? 0); }).catch(() => undefined);

  /** The launcher (Bearer launcher token) asks for a one-time code and opens the Workshop with it. */
  app.post(`${ROOT}/owner-login/code`, handle(async (_ops, identity, request, reply) => {
    const bearer = request.headers.authorization?.startsWith("Bearer ") ? request.headers.authorization.slice(7).trim() : undefined;
    if (identity.kind !== "owner" || !sameSecret(bearer, process.env.SNARKROUTE_LAUNCHER_TOKEN)) {
      return reply.code(403).send({ ok: false, code: "LAUNCHER_ONLY", error: "Одноразовый код выдаётся только лаунчеру." });
    }
    return { ok: true, code: codes.issue(), expiresInMs: OWNER_CODE_TTL_MS };
  }));

  /** The Workshop page redeems the code for a session. No browser header is trusted here. */
  app.post(`${ROOT}/owner-session`, handle(async (ops, _identity, request, reply) => {
    const code = ((request.body ?? {}) as { code?: string }).code;
    if (typeof code !== "string" || !codes.redeem(code)) return reply.code(401).send({ ok: false, code: "BAD_OWNER_CODE", error: "Код входа недействителен, истёк или уже использован: нажмите «Войти» ещё раз." });
    return { ok: true, session: ops.registry.issueOwnerSession(OWNER_SESSION_TTL_MS, ownerEpoch(ops)), expiresInMs: OWNER_SESSION_TTL_MS };
  }));

  /** Ends every owner session at once (lost device, shared screen). */
  app.post(`${ROOT}/owner-session/revoke-all`, handle(async (ops, identity) => {
    ownerOnly(identity, "Отзыв сессий");
    const epoch = ownerEpoch(ops) + 1;
    ownerEpochs.set(ops, epoch);
    await ops.store.writeState("owner-sessions", { epoch, revokedAt: new Date().toISOString() });
    // D-24: powers of attorney end with the sessions.
    unrealGateway.revokeProject();
    const grants = await ops.ownerGrants.revoke("all", "revoke-all");
    return { ok: true, epoch, grantsRevoked: grants.length };
  }));

  // D-24: the owner's powers of attorney. Only the owner session lists, approves, denies and revokes them.
  app.get(`${ROOT}/owner-grants`, handle(async (ops, identity) => {
    ownerOnly(identity, "Доверенности");
    return { ok: true, grants: ops.ownerGrants.list() };
  }));
  app.post(`${ROOT}/owner-grants/:id`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Доверенности");
    const id = (request.params as { id: string }).id;
    const action = ((request.body ?? {}) as { action?: string }).action;
    if (action === "approve" || action === "deny") return { ok: true, grant: await ops.ownerGrants.decide({ id }, action === "approve", "workshop") };
    if (action === "revoke") return { ok: true, revoked: await ops.ownerGrants.revoke(id, "workshop") };
    throw new AgentOpsError("BAD_REQUEST", "action: approve, deny или revoke.", {}, 400);
  }));

  /** A launched agent renews its own token before it expires; the identity never changes. */
  app.post(`${ROOT}/token/refresh`, handle(async (ops, identity) => {
    if (identity.kind !== "app" && identity.kind !== "persona") throw new AgentOpsError("NOT_RENEWABLE", "Продлевается только токен запущенного агента.", {}, 403);
    return { ok: true, token: ops.registry.issueAgentToken(identity, AGENT_TOKEN_TTL_MS), expiresInMs: AGENT_TOKEN_TTL_MS };
  }));

  app.get(`${ROOT}/status`, handle(async (ops, identity) => {
    const status = await ops.status();
    const tasks = ops.tasks.list({ limit: 200 }).filter(task => ops.tasks.canRead(task, identity)).slice(0, 60);
    return { ok: true, ...status, identity: { id: identity.id, kind: identity.kind },
      // Other agents' leases and locks are visible as occupancy, not as their task details.
      leases: identity.kind === "owner" ? status.leases : status.leases.map(lease => ({ ...lease, taskId: lease.agentId === identity.id ? lease.taskId : undefined, purpose: lease.agentId === identity.id ? lease.purpose : "занято другим агентом" })),
      resourceEvents: identity.kind === "owner" ? ops.dispatcher.recentEvents() : [],
      locks: identity.kind === "owner" ? status.locks : status.locks.map(lock => ({ ...lock, owner: undefined, waiting: [], ownerTaskId: tasks.some(task => task.id === lock.ownerTaskId) ? lock.ownerTaskId : "другая задача" })),
      tasks: tasks.map(task => taskSummary(ops, task)) };
  }));

  app.get(`${ROOT}/observability`, handle(async (ops, identity, request) => {
    const query = (request.query ?? {}) as { taskId?: string; agentId?: string; state?: string; limit?: string };
    return { ok: true, ...(await new AgentOpsObservability(ops.store).snapshot(identity, {
      taskId: query.taskId, agentId: query.agentId, state: query.state, limit: query.limit ? Number(query.limit) : undefined
    })) };
  }));

  app.get(`${ROOT}/whoami`, handle(async (ops, identity) => ({ ok: true, identity: { id: identity.id, kind: identity.kind, policy: identity.policy, taskId: identity.taskId },
    brief: agentBrief(identity), mode: await ops.mode() })));

  // E1/E2: the Workshop's recurring jobs and every other schedule source, in one list.
  app.get(`${ROOT}/schedules`, handle(async ops => ({ ok: true, ...ops.scheduler.list() })));
  app.post<{ Params: { id: string } }>(`${ROOT}/schedules/:id/run`, handle(async (ops, identity, request) => {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Внеочередной запуск расписания — действие владельца.", {}, 403);
    const id = (request.params as { id: string }).id;
    return { ok: true, id, state: await ops.scheduler.runNow(id) };
  }));
  // F: shared Workshop knowledge.
  app.get(`${ROOT}/knowledge`, handle(async (ops, _identity, request) => { const q = (request.query ?? {}) as { q?: string; limit?: string }; return { ok: true, ...(q.q ? await ops.knowledge.search(q.q, { limit: Number(q.limit) || undefined }) : { notes: await ops.knowledge.list() }) }; }));
  app.post(`${ROOT}/knowledge/notes`, handle(async (ops, identity, request) => ({ ok: true, note: await ops.knowledge.note(identity, (request.body ?? {}) as Record<string, unknown>) })));
  // E4/E5: one money envelope for every agent. Reserve before spending, settle after; above the limit — needs_money.
  app.get(`${ROOT}/money`, handle(async (ops, identity) => ({ ok: true, ...(await ops.money.status(identity)) })));
  // One limit source (owner's «Решения» №41): this answers 409 with where the limit lives.
  app.put(`${ROOT}/money/limit`, handle(async (ops, identity, request) => { await ops.money.setLimit(identity, request.body); return { ok: false }; }));
  // Totals only (no reservations, no purposes) for Tove's envelope, which already reads this address as a fact source.
  app.get("/api/budget", async (_request, reply) => {
    try { return await (await ready).money.published(); }
    catch { return reply.code(503).send({ ok: false, error: "Конверт Мастерской ещё не готов." }); }
  });
  app.post(`${ROOT}/money/reservations`, handle(async (ops, identity, request) => ({ ok: true, ...(await ops.money.reserve(identity, (request.body ?? {}) as { key: unknown; amount: unknown; purpose: unknown; taskId?: unknown })) })));
  app.post(`${ROOT}/money/reservations/:id/settle`, handle(async (ops, identity, request) => ({ ok: true, ...(await ops.money.settle(identity, { ...((request.body ?? {}) as object), id: (request.params as { id: string }).id } as { id: unknown; outcome: unknown; actual?: unknown; note?: unknown })) })));
  // D-17: what is left on each paid API account and the owner's weekly limit per provider. Reading is for the owner
  // and trusted agents; only the owner sets a limit. These limits bound model calls, not the №41 envelope.
  app.get(`${ROOT}/provider-money`, handle(async (ops, identity, request) => {
    if (identity.kind !== "owner" && identity.policy.level < 3) throw new AgentOpsError("OWNER_ONLY", "Деньги провайдеров видят владелец и доверенные агенты.", {}, 403);
    const balances = await readProviderBalances({ force: (request.query as { refresh?: string }).refresh === "1" && identity.kind === "owner" });
    const spend = await ops.providerSpend.status(balances.map(balance => balance.id));
    return { ok: true, weekStart: spend.weekStart, rubPerUsd: spend.rubPerUsd, canEdit: identity.kind === "owner",
      providers: balances.map(balance => ({ ...balance, week: spend.providers.find(item => item.provider === balance.id)! })) };
  }));
  app.put(`${ROOT}/provider-money/:provider/limit`, { bodyLimit: 4096 }, handle(async (ops, identity, request) =>
    ({ ok: true, week: await ops.providerSpend.setLimit(identity, (request.params as { provider: string }).provider, (request.body ?? {}) as { amount?: unknown; currency?: unknown }) })));
  app.get(`${ROOT}/catalog`, handle(async (ops, identity, request) => {
    const query = request.query as { kind?: string; query?: string; availableOnly?: string };
    const entries = await ops.catalog.list(identity, { kind: query.kind as never, query: query.query, availableOnly: query.availableOnly === "1" });
    if (identity.kind !== "owner") return { ok: true, entries };
    const used = catalogUsage(ops.tasks.list({ limit: Infinity }), ops.catalog.groups, ops.dispatcher.listProfiles());
    return { ok: true, entries: entries.map(entry => used.has(entry.id) ? { ...entry, lastUsed: used.get(entry.id) } : entry) };
  }));

  app.get(`${ROOT}/catalog/:id`, handle(async (ops, identity, request, reply) => {
    const detail = await ops.catalog.detail(identity, (request.params as { id: string }).id);
    if (detail && identity.kind === "owner") {
      // Where this instrument really worked: the projects of the tasks it carried out.
      const name = detail.id.slice(detail.id.indexOf(":") + 1), used = new Map<string, number>();
      for (const task of ops.tasks.list({ limit: Infinity })) if (task.spec.projectId && (task.attempts.some(attempt => attempt.executor === name) || task.spec.tools?.includes(name))) used.set(task.spec.projectId, (used.get(task.spec.projectId) ?? 0) + 1);
      const titles = used.size ? new Map((await (options.projectCatalog ?? (async () => (await import("../libraries/service")).projectLocations()))().catch(() => [])).map(project => [project.id, project.title])) : new Map<string, string>();
      detail.details = { ...detail.details, projects: [...used].map(([id, tasks]) => ({ id, title: titles.get(id) ?? id, tasks })).sort((a, b) => b.tasks - a.tasks).slice(0, 20), ...(detail.kind === "executor" ? { spend: executorSpend(ops.tasks.list({ limit: Infinity }), name) } : {}) };
    }
    return detail ? { ok: true, entry: detail } : reply.code(404).send({ ok: false, error: "Нет такой записи каталога." });
  }));

  app.post(`${ROOT}/route`, handle(async (ops, identity, request) => {
    const spec = normalizeSpec(request.body as TaskSpec);
    await ops.tasks.refreshExecutorProbes(false);
    return { ok: true, candidates: ops.tasks.previewRoute(spec, identity.policy)
      .map(candidate => ({ ...candidate, availability: ops.ledger.availability(candidate.executorId, candidate.tier) })) };
  }));

  // The same preflight the MCP tool workshop_preflight runs, over HTTP: the golden button and the chat clients use
  // one code path. Read-only; answers PREFLIGHT_UNAVAILABLE instead of imitating a check when a source is down.
  app.post(`${ROOT}/preflight`, handle(async (ops, identity, request) => {
    const body = (request.body ?? {}) as { request?: unknown; mode?: unknown };
    const preflight = await runWorkshopPreflight({
      passportVersion: () => readPassportVersion(),
      catalog: target => ops.catalog.list(target),
      knowledge: async query => (await ops.knowledge.search(query, { limit: 8 })).hits,
      route: routePreviewFor(ops.tasks)
    }, identity, { request: typeof body.request === "string" ? body.request : "", mode: body.mode === "autonomous" ? "autonomous" : "route" });
    return { ok: preflight.status === "ok", preflight };
  }));

  /** Would a lease be granted right now? Reserves nothing. */
  app.post(`${ROOT}/admission`, handle(async (ops, identity, request) => {
    identified(identity);
    const body = (request.body ?? {}) as { class?: "heavy" | "light"; vramMiB?: number; ramMiB?: number; runtimeId?: string };
    const decision = await ops.dispatcher.preview({ holder: "preview", agentId: identity.id, purpose: "preview", origin: identity.kind === "owner" ? "owner" : ops.tasks.resourceOriginForTask(identity.taskId), requiresExplicitRuntimeConfirmation: identity.kind !== "owner",
      class: body.class === "heavy" ? "heavy" : "light", vramMiB: body.vramMiB, ramMiB: body.ramMiB, runtimeId: body.runtimeId });
    if (body.class === "heavy" && !identity.policy.canUseHeavyGpu) return { ok: true, granted: false, waitFor: "resources", reason: "Политика агента не разрешает тяжёлую работу с GPU." };
    return { ok: true, ...decision };
  }));

  app.get(`${ROOT}/tasks`, handle(async (ops, identity, request) => {
    const query = request.query as { state?: string; limit?: string; mine?: string; archive?: string; view?: string; offset?: string };
    const archive = query.archive === "archived" || query.archive === "unarchived" ? query.archive : undefined;
    const visible = ops.tasks.list({ agentId: query.mine === "1" ? identity.id : undefined,
      states: query.state ? query.state.split(",") as TaskState[] : undefined, archive, limit: Infinity })
      .filter(task => ops.tasks.canRead(task, identity));
    const limit = Math.max(1, Math.min(500, Math.floor(Number(query.limit)) || 100));
    if (query.view === "commands") {
      ownerOnly(identity, "История поручений");
      return commandTasks(visible, request.query as { from?: string; until?: string; scope?: string });
    }
    if (query.view !== "board") return { ok: true, tasks: visible.slice(0, limit) };
    // Sort only after checking access. Old paused tasks must not be displaced by recent completions.
    visible.sort((a, b) => Number(TERMINAL_STATES.has(a.state)) - Number(TERMINAL_STATES.has(b.state))
      || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    const relations = taskRelations(visible);
    const offset = Math.max(0, Math.floor(Number(query.offset)) || 0);
    // A digest of the readable order prevents a changed queue from silently
    // skipping or repeating tasks between offsets. No cross-user revision.
    const revision = createHash("sha256");
    const goalState = (task: AgentTask) => task.spec.goalId ? ops.goals.stateFor(task.spec.goalId, identity) : undefined;
    for (const task of visible) {
      revision.update(JSON.stringify([task.id, task.state, task.spec.goalId, goalState(task)]));
    }
    return { ok: true, total: visible.length, revision: revision.digest("hex"),
      loadIssues: identity.kind === "owner" ? ops.tasks.startupIssues() : undefined,
      tasks: visible.slice(offset, offset + limit).map(task => ({ ...boardTask(task, relations(task.id)), goalState: goalState(task) })) };
  }));

  app.post(`${ROOT}/tasks`, handle(async (ops, identity, request, reply) => {
    const { task, deduplicated } = await ops.tasks.submit(identity, request.body as TaskSpec);
    return reply.code(deduplicated ? 200 : 202).send({ ok: true, deduplicated, task });
  }));

  // D-19: the same restart over HTTP, for when the MCP session went stale after the previous restart. Loaded on call only.
  const restarts = async (ops: AgentOps) => (await import("../agent-ops/service-restart")).serviceRestart(() => ops.tasks.list({ limit: 10000 }));
  app.post(`${ROOT}/restart`, handle(async (ops, identity, request, reply) => {
    const body = (request.body ?? {}) as { service?: string; reason?: string };
    if (body.service !== "snarkroute" && body.service !== "snarkbridge") return reply.code(400).send({ ok: false, error: "service: snarkroute или snarkbridge" });
    return reply.code(202).send(await (await restarts(ops)).restart(identity, body.service, String(body.reason ?? "")));
  }));
  app.get(`${ROOT}/restart`, handle(async ops => { const r = await restarts(ops); return { ok: true, grant: await r.grant(), journal: await r.journal(20) }; }));

  // D1: goals are what is wanted; tasks with spec.goalId are their stages.
  app.get(`${ROOT}/goals`, handle(async (ops, identity, request) => {
    const query = request.query as { state?: string; limit?: string };
    return { ok: true, goals: ops.goals.list(identity, { states: query.state ? query.state.split(",") as GoalState[] : undefined, limit: Number(query.limit) || 100 }) };
  }));
  app.post(`${ROOT}/goals`, handle(async (ops, identity, request, reply) => reply.code(201).send({ ok: true, goal: ops.goals.view(await ops.goals.create(identity, (request.body ?? {}) as Record<string, unknown>)) })));
  app.get(`${ROOT}/goals/:id`, handle(async (ops, identity, request) => ({ ok: true, goal: ops.goals.view(ops.goals.require((request.params as { id: string }).id, identity)) })));
  app.post(`${ROOT}/goals/:id/close`, handle(async (ops, identity, request) => {
    const body = (request.body ?? {}) as { state?: string; note?: string };
    if (body.state !== "done" && body.state !== "cancelled") throw new AgentOpsError("BAD_GOAL", "state: done или cancelled.", {}, 400);
    return { ok: true, goal: await ops.goals.close((request.params as { id: string }).id, identity, body.state, body.note) };
  }));

  app.post(`${ROOT}/goals/:id/hold`, handle(async (ops, identity, request) => { const body = (request.body ?? {}) as { paused?: unknown; note?: unknown }; return { ok: true, goal: await ops.goals.hold((request.params as { id: string }).id, identity, body.paused === true, typeof body.note === "string" ? body.note : undefined) }; }));
  app.post(`${ROOT}/goals/:id/measure`, handle(async (ops, identity, request) => ({ ok: true, goal: await ops.goals.measure((request.params as { id: string }).id, identity, ((request.body ?? {}) as { measures?: unknown }).measures) })));
  app.post(`${ROOT}/goals/:id/ask`, handle(async (ops, identity, request) => ({ ok: true, goal: await ops.goals.ask((request.params as { id: string }).id, identity, (request.body ?? {}) as { reason?: unknown; text?: unknown }) })));
  app.post(`${ROOT}/goals/:id/answer`, handle(async (ops, identity, request) => ({ ok: true, goal: await ops.goals.answer((request.params as { id: string }).id, identity, ((request.body ?? {}) as { answer?: unknown }).answer) })));

  // D4: work kept in other systems (Tove, Factory, …), projected read-only; a system may push its own items.
  app.get(`${ROOT}/registry`, handle(async (ops, identity, request) => {
    if (identity.kind !== "owner" && identity.policy.level < 3) throw new AgentOpsError("OWNER_ONLY", "Общий реестр видят владелец и доверенные агенты.", {}, 403);
    const work = await ops.work.list({ refresh: (request.query as { refresh?: string }).refresh === "1" });
    return { ok: true, ...work, items: linkWork(work.items, ops.tasks.list({ limit: Infinity }).filter(task => ops.tasks.canRead(task, identity))), coverage: coverageList(await componentLabels()) };
  }));
  app.put(`${ROOT}/registry/:system/:id`, handle(async (ops, identity, request) => {
    const params = request.params as { system: string; id: string };
    return { ok: true, item: await ops.work.push(identity, params.system, params.id, (request.body ?? {}) as Record<string, unknown>) };
  }));

  // T05/T06: measured quality per (executor, task kind) and local-vs-subscription economy, built only
  // from the existing task journal and its own `shadow_routing` events (tasks.ts) — no parallel registry.
  app.get(`${ROOT}/executor-performance`, handle(async (ops, identity, request) => {
    if (identity.kind !== "owner" && identity.policy.level < 3) throw new AgentOpsError("OWNER_ONLY", "Статистику исполнителей видят владелец и доверенные агенты.", {}, 403);
    const tasks = ops.tasks.list({ limit: 5000 });
    const minSample = Number((request.query as { minSample?: string }).minSample) || 3;
    const rows = executorPerformanceReport(tasks, minSample);
    const economy = executorEconomyReport(rows);
    const terminal = tasks.filter(task => task.state === "verified" || task.state === "failed");
    const eventsByTaskId = new Map(await Promise.all(terminal.map(async task => [task.id, await ops.tasks.events(task.id)] as const)));
    // byModel: one executor (e.g. local_route) can run several local models; the executor rows alone cannot compare them.
    return { ok: true, rows, economy, economyLines: executorEconomyLines(economy), shadowAccuracy: shadowRoutingAccuracyReport(tasks, eventsByTaskId), stats: summarizeExecutorPerformance(tasks), report: rows, byModel: modelPerformanceReport(tasks, minSample) };
  }));

  app.get(`${ROOT}/workshop-performance`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Эффективность Мастерской");
    const value = (request.query as { period?: string }).period ?? "week";
    if (typeof value !== "string" || !Object.hasOwn(WORKSHOP_PERFORMANCE_PERIODS, value)) {
      throw new AgentOpsError("BAD_PERIOD", "Выберите период отчёта: день, неделя или месяц.", {}, 400);
    }
    const period = value as WorkshopPerformancePeriod;
    const now = Date.now();
    const tasks = ops.tasks.list({ limit: Number.POSITIVE_INFINITY });
    const { decided } = workshopPerformanceTasks(tasks, period, now);
    const eventsByTaskId = new Map<string, TaskEvent[]>();
    const loadProjects = options.performanceProjects ?? (async () => (await import("../libraries/service")).listLibraryProjects());
    const needsProjects = decided.some(task => task.spec.projectId || task.worktree?.repo || task.spec.workspace || task.workdir);
    const projectList = needsProjects ? await loadProjects().catch(() => undefined) : undefined;
    const projects = [...(projectList?.projects ?? [])].sort((a, b) => b.path.length - a.path.length);
    const coverage = { damagedJournals: 0, projectsUnavailable: needsProjects && !projectList, incompleteQueue: !!ops.tasks.startupIssues() };
    // Keep task outcomes, but never time a wait across a gap in a damaged journal.
    for (let start = 0; start < decided.length; start += 12) {
      await Promise.all(decided.slice(start, start + 12).map(async task => {
        const history = await ops.tasks.eventHistory(task.id, FULL_JOURNAL);
        if (history.eventIssues) coverage.damagedJournals += 1;
        else eventsByTaskId.set(task.id, history.events);
      }));
    }
    const report = workshopPerformanceReport(tasks, {
      now, period, eventsByTaskId,
      projectFor(task) {
        const id = task.spec.projectId;
        if (id) return projects.find(project => project.id === id)?.title ?? id;
        const workspace = task.worktree?.repo ?? task.spec.workspace ?? task.workdir;
        return workspace ? projects.find(project => workspaceAllowed(workspace, [project.path]))?.title : undefined;
      },
    });
    return { ok: true, report: { ...report, coverage } };
  }));

  // D3: mail between agents; GET /mail/wait is a long poll that returns as soon as a letter arrives.
  app.post(`${ROOT}/mail`, handle(async (ops, identity, request, reply) => reply.code(201).send({ ok: true, letter: await ops.mail.send(identity, (request.body ?? {}) as Record<string, unknown>) })));
  app.get(`${ROOT}/mail`, handle(async (ops, identity, request) => {
    const query = request.query as { box?: string; unacknowledged?: string; since?: string; limit?: string };
    return { ok: true, letters: ops.mail.inbox(identity, { box: query.box, unacknowledged: query.unacknowledged === "1", since: query.since, limit: Number(query.limit) || undefined }) };
  }));
  app.get(`${ROOT}/mail/sent`, handle(async (ops, identity) => ({ ok: true, letters: ops.mail.sent(identity) })));
  app.get(`${ROOT}/mail/wait`, handle(async (ops, identity, request) => {
    const query = request.query as { timeoutMs?: string; box?: string };
    return { ok: true, letters: await ops.mail.wait(identity, Number(query.timeoutMs) || 25_000, query.box) };
  }));
  app.post(`${ROOT}/mail/:id/ack`, handle(async (ops, identity, request) => ({ ok: true, letter: await ops.mail.ack(identity, (request.params as { id: string }).id, ((request.body ?? {}) as { note?: string }).note) })));

  // D2: the Secretary's Telegram bot, owner only. The token goes in and is never returned.
  // The owner's switch: a subscription (Claude, Codex) is not used by any automatic executor while paused.
  app.post(`${ROOT}/executors/pause`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Выключение подписки");
    const body = (request.body ?? {}) as { family?: string; paused?: boolean; note?: string };
    if (body.family !== "claude" && body.family !== "codex") throw new AgentOpsError("BAD_REQUEST", "family: claude или codex.", {}, 400);
    await ops.ledger.setOwnerPause(body.family, body.paused !== false, body.note);
    await ops.tasks.automationPolicyChanged();
    return { ok: true, ownerPaused: ops.ledger.limits.ownerPaused ?? {} };
  }));
  // Questions the queue put to the owner (blocked with an owner reason), answered from the Secretary tab.
  app.get(`${ROOT}/owner-questions`, handle(async (ops, identity) => {
    ownerOnly(identity, "Вопросы агентов");
    const budgets = new Map<string, ReturnType<typeof ops.tasks.chainBudget>>();
    function budget(id: string) {
      if (!budgets.has(id)) budgets.set(id, ops.tasks.chainBudget(id));
      return budgets.get(id)!;
    }
    const questions = ops.tasks.list({ states: ["blocked"], limit: Infinity }).filter(task => task.ownerReason).map(task => ({
      id: task.id, agentId: task.agentId, title: task.spec.goal.split(/\r?\n/)[0].slice(0, 240), goal: task.spec.goal.slice(0, 1200),
      reason: task.reason ?? "", ownerReason: task.ownerReason, nextStep: task.nextStep ?? "", updatedAt: task.updatedAt,
      projectId: task.spec.projectId, ownerQuestionAt: task.ownerQuestionAt, rootTaskId: task.chain.rootTaskId, discussionKey: taskDiscussionKey(task),
      budget: /потолок|бюджет/i.test(task.reason ?? ""), usage: budget(task.chain.rootTaskId), taskUsage: ops.tasks.budgetUsage(task) }));
    // Goal questions belong to the same window: the owner is asked and answers at the Secretary, nowhere else (R-08).
    const goalQuestions = ops.goals.openQuestions(identity).map(goal => ({
      goalId: goal.id, discussionKey: goalDiscussionKey(goal), title: goal.title, reason: goal.ownerQuestion!.reason, text: goal.ownerQuestion!.text, at: goal.ownerQuestion!.at, by: goal.ownerQuestion!.by }));
    // D-24: a pending power-of-attorney request is a question to the owner too.
    const grantRequests = ops.ownerGrants.pending().map(grant => ({ id: grant.id, agentId: grant.agentId, agentLabel: grant.agentLabel, scopes: grant.scopes, reason: grant.reason, code: grant.code, ttlMinutes: grant.ttlMinutes, createdAt: grant.createdAt, requestExpiresAt: grant.requestExpiresAt }));
    const activeGrants = ops.ownerGrants.list().filter(grant => grant.state === "approved").map(grant => ({ id: grant.id, agentLabel: grant.agentLabel, scopes: grant.scopes, expiresAt: grant.expiresAt, uses: grant.uses.length }));
    return { ok: true, questions, goalQuestions, grantRequests, activeGrants, incomplete: Boolean(ops.tasks.startupIssues()) };
  }));
  app.post(`${ROOT}/owner-questions/:id`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Вопросы агентов");
    const id = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as { action?: string; note?: string; discussionKey?: string };
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 4000) : "";
    const task = ops.tasks.requireReadable(id, identity);
    if (body.discussionKey !== undefined && (task.state !== "blocked" || !task.ownerReason || body.discussionKey !== taskDiscussionKey(task)))
      throw new AgentOpsError("STALE_QUESTION", "Вопрос задачи изменился. Обнови карточку.", {}, 409);
    if (body.action === "stop") return { ok: true, task: await ops.tasks.cancel(id, identity, note || "Остановлено владельцем из «Вопросов агентов».") };
    if (body.action === "extend") {
      // Subscription runs are a flat-fee quota: the owner adds a fresh portion on top of the automatic ceilings
      // (raising to a ceiling the chain already reached would change nothing and the question would come back).
      const reason = note || "Владелец продлил из «Вопросов агентов».";
      await ops.tasks.ownerExtendRuns(id, identity, 12, reason);
      return { ok: true, added: 12, rootTaskId: task.chain.rootTaskId, task: await ops.tasks.resolve(id, identity, "continue", reason) };
    }
    if (body.action === "answer") {
      if (!note) throw new AgentOpsError("BAD_REQUEST", "Напиши ответ.", {}, 400);
      const receiptUrl = task.ownerDecisions?.at(-1)?.discussionUrl;
      const key = task.state === "blocked" ? taskDiscussionKey(task) : receiptUrl ? decodeURIComponent(receiptUrl.split("/").at(-1)!) : `task:${id}`;
      const previous = await ops.secretary.discussions.get(key);
      const discussion = await ops.secretary.discussions.decide(key, identity, { answer: note, expectedQuestion: previous.question.question });
      return { ok: true, task: ops.tasks.get(id), discussion };
    }
    throw new AgentOpsError("BAD_REQUEST", "action: extend, answer или stop.", {}, 400);
  }));
  // The owner's phone as a read-only SMS inbox for Buzha (registration codes, replies). Credentials never come back.
  app.get(`${ROOT}/sms`, handle(async (_ops, identity) => { ownerOnly(identity, "SMS-шлюз"); return { ok: true, sms: await smsGateway(agentOpsDataDirectory()).status() }; }));
  app.post(`${ROOT}/sms`, handle(async (_ops, identity, request) => {
    ownerOnly(identity, "SMS-шлюз");
    const body = (request.body ?? {}) as { url?: unknown; username?: unknown; password?: unknown; ownerPhone?: string; disconnect?: boolean; test?: boolean };
    const gateway = smsGateway(agentOpsDataDirectory());
    if (body.disconnect) return { ok: true, sms: await gateway.disconnect() };
    if (body.ownerPhone !== undefined) return { ok: true, sms: await gateway.pairOwnerNumber(body.ownerPhone) };
    if (body.test) { const { messages } = await gateway.inbox({ limit: 3 }); return { ok: true, sms: await gateway.status(), sample: messages.map(message => ({ sender: message.sender, receivedAt: message.receivedAt })) }; }
    try { return { ok: true, sms: await gateway.configure(body) }; }
    catch (error) { throw new AgentOpsError("SMS_GATEWAY", error instanceof Error ? error.message : String(error), {}, 400); }
  }));
  app.get(`${ROOT}/secretary/telegram`, handle(async (ops, identity) => { ownerOnly(identity, "бот Секретаря"); return { ok: true, telegram: ops.telegram.status() }; }));
  app.post(`${ROOT}/secretary/telegram`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "бот Секретаря");
    const body = (request.body ?? {}) as { token?: string; minIntervalMinutes?: number; disconnect?: boolean; quiet?: boolean };
    if (body.disconnect) return { ok: true, telegram: await ops.telegram.disconnect() };
    if (typeof body.quiet === "boolean") return { ok: true, telegram: await ops.telegram.setQuiet(body.quiet) };
    if (typeof body.token === "string" && body.token.trim()) return { ok: true, telegram: await ops.telegram.connect(body.token) };
    if (body.minIntervalMinutes !== undefined) {
      if (!ops.telegram.channel) throw new AgentOpsError("BAD_REQUEST", "Сначала подключи бота.", {}, 400);
      await ops.telegram.channel.setInterval(Number(body.minIntervalMinutes));
      return { ok: true, telegram: ops.telegram.status() };
    }
    throw new AgentOpsError("BAD_REQUEST", "Нужен token, minIntervalMinutes или disconnect.", {}, 400);
  }));

  // D2: a goal said to the Secretary is registered, planned into stages and handed to the queue.
  app.post(`${ROOT}/secretary/messages`, handle(async (ops, identity, request, reply) => reply.code(202).send({ ok: true, message: await ops.secretary.receive(identity, (request.body ?? {}) as Record<string, unknown>) })));
  app.get(`${ROOT}/secretary`, handle(async (ops, identity) => {
    if (identity.kind !== "owner" && identity.id !== "app:secretary" && identity.policy.level < 3) throw new AgentOpsError("OWNER_ONLY", "Входящие Секретаря видят владелец и доверенные агенты.", {}, 403);
    return { ok: true, ...ops.secretary.status() };
  }));

  app.get(`${ROOT}/tasks/:id`, handle(async (ops, identity, request) => {
    const task = ops.tasks.requireReadable((request.params as { id: string }).id, identity);
    const adjacent = ops.tasks.list({ limit: Infinity }).filter(row =>
      (row.id === task.chain.parentTaskId || row.chain.parentTaskId === task.id) && ops.tasks.canRead(row, identity));
    const relations = taskRelations([task, ...adjacent])(task.id);
    return { ok: true, task, relations, summary: taskSummary(ops, task), chainBudget: ops.tasks.chainBudget(task.chain.rootTaskId), taskBudget: ops.tasks.budgetUsage(task), ...await ops.tasks.eventHistory(task.id) };
  }));

  app.get(`${ROOT}/tasks/:id/tree`, handle(async (ops, identity, request) => {
    const task = ops.tasks.requireReadable((request.params as { id: string }).id, identity);
    const chain = ops.tasks.list({ limit: Infinity }).filter(row => row.chain.rootTaskId === task.chain.rootTaskId);
    let goal: { id: string; title: string; state: string } | undefined;
    if (task.spec.goalId) try { const found = ops.goals.require(task.spec.goalId, identity); goal = { id: found.id, title: found.title, state: found.state }; } catch { /* the goal is not visible to this reader */ }
    const projectTitle = task.spec.projectId && identity.kind === "owner"
      ? (await (options.projectCatalog ?? (async () => (await import("../libraries/service")).projectLocations()))().catch(() => [])).find(project => project.id === task.spec.projectId)?.title : undefined;
    return { ok: true, tree: taskTree(task, { chain, canRead: row => ops.tasks.canRead(row, identity), usage: ops.tasks.budgetUsage(task), goal, projectTitle,
      // Discussions with the Secretary belong to the owner.
      discussions: identity.kind === "owner" ? ops.secretary.discussions.list() : [] }) };
  }));

  app.get(`${ROOT}/tasks/:id/result`, handle(async (ops, identity, request) => {
    const task = ops.tasks.requireReadable((request.params as { id: string }).id, identity);
    return { ok: true, id: task.id, state: task.state, reason: task.reason, accepted: task.state === "verified", verified: task.state === "verified", result: task.result ?? null, contract: task.contract, decisions: task.reviews, evidence: task.evidence };
  }));

  app.get(`${ROOT}/tasks/:id/media-result`, handle(async (ops, identity, request, reply) => {
    ownerOnly(identity, "Предпросмотр результата");
    reply.header("Cache-Control", "no-store");
    const task = ops.tasks.requireReadable((request.params as { id: string }).id, identity);
    return mediaResult(task, (request.query as { index?: string }).index, ops.registry.policyForAgent(identity.id).workspaceRoots);
  }));

  app.get(`${ROOT}/tasks/:id/changes`, handle(async (ops, identity, request, reply) => {
    ownerOnly(identity, "Просмотр изменений");
    reply.header("Cache-Control", "no-store");
    return { ok: true, ...await resultChanges(ops.tasks.requireReadable((request.params as { id: string }).id, identity)) };
  }));

  app.post(`${ROOT}/tasks/:id/open-folder`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Открытие папки результата");
    const folder = await resultFolder(ops.tasks.requireReadable((request.params as { id: string }).id, identity), ops.registry.policyForAgent(identity.id).workspaceRoots);
    (options.openFolder ?? showInExplorer)(folder);
    return { ok: true };
  }));

  app.post(`${ROOT}/tasks/:id/open-file`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Открытие документа результата");
    const path = await resultDocument(ops.tasks.requireReadable((request.params as { id: string }).id, identity), (request.body as { index?: unknown } | undefined)?.index, ops.registry.policyForAgent(identity.id).workspaceRoots);
    (options.openFolder ?? showInExplorer)(path);
    return { ok: true };
  }));

  app.get(`${ROOT}/tasks/:id/text-result`, handle(async (ops, identity, request, reply) => {
    ownerOnly(identity, "Текстовый результат");
    const task = ops.tasks.requireReadable((request.params as { id: string }).id, identity);
    if (task.state !== "verified" || !task.result?.artifactPath) return { ok: true, text: null, truncated: false };
    try {
      const text = await ops.store.readArtifact(task.id, "result.md");
      return { ok: true, text: text.slice(0, 65_536), truncated: text.length > 65_536 };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return reply.code(404).send({ ok: false, error: "Сохранённый файл результата отсутствует." });
      throw error;
    }
  }));

  app.get(`${ROOT}/tasks/:id/log`, handle(async (ops, identity, request) => {
    const task = ops.tasks.requireReadable((request.params as { id: string }).id, identity);
    return { ok: true, log: await ops.tasks.log(task.id) };
  }));

  app.post<{ Params: { id: string } }>(`${ROOT}/tasks/:id/owner-priority`, handle(async (ops, identity, request) => ({ ok: true, task: await ops.tasks.prioritizeOwnerOrder((request.params as { id: string }).id, identity) })));
  app.post<{ Params: { id: string } }>(`${ROOT}/tasks/:id/cancel`, handle(async (ops, identity, request) => ({ ok: true, task: await ops.tasks.cancel((request.params as { id: string }).id, identity) })));
  app.post<{ Params: { id: string } }>(`${ROOT}/tasks/:id/budget`, handle(async (ops, identity, request) => { const body=request.body as { budget: { wallMinutes?: number; activeMinutes?: number; subscriptionRuns?: number; maxAttempts?:number }; reason: string }; return {ok:true,task:await ops.tasks.reviseBudget((request.params as {id:string}).id,identity,body.budget,body.reason)}; }));

  app.post(`${ROOT}/tasks/:id/close-obsolete`, handle(async (ops, identity, request) => ({ ok: true, task: await ops.tasks.closeObsolete((request.params as { id: string }).id, identity) })));
  app.post(`${ROOT}/tasks/archive-old-tests`, handle(async (ops, identity) => ({ ok: true, archived: await ops.tasks.archiveOldTests(identity) })));
  app.post(`${ROOT}/locks/recheck`, handle(async (ops, identity) => ({ ok: true, locks: await ops.tasks.recheckLocks(identity) })));

  app.put(`${ROOT}/tasks/:id/archive`, handle(async (ops, identity, request) => {
    const archived = (request.body as { archived?: boolean } | undefined)?.archived;
    if (typeof archived !== "boolean") throw new AgentOpsError("BAD_REQUEST", "Укажите archived: true или false.", {}, 400);
    return { ok: true, task: await ops.tasks.archive((request.params as { id: string }).id, identity, archived) };
  }));

  app.post(`${ROOT}/tasks/:id/owner-review`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Личная приёмка");
    const body = (request.body ?? {}) as { reviewId: string; decision: "accept" | "rework"; note?: string };
    return { ok: true, task: await ops.tasks.ownerReview((request.params as { id: string }).id, identity, body) };
  }));

  app.post(`${ROOT}/tasks/:id/resolve`, handle(async (ops, identity, request) => {
    const body = (request.body ?? {}) as { action?: "requeue" | "continue" | "mark_failed" | "mark_verified"; note?: string };
    if (!body.action) throw new AgentOpsError("BAD_REQUEST", "Нужно действие: requeue, continue, mark_failed или mark_verified.", {}, 400);
    return { ok: true, task: await ops.tasks.resolve((request.params as { id: string }).id, identity, body.action, body.note) };
  }));

  app.post(`${ROOT}/tasks/:id/verify`, handle(async (ops, identity, request) => ({ ok: true, task: await ops.tasks.verify((request.params as { id: string }).id, identity) })));

  for (const action of ["pause", "resume"] as const) app.post(`${ROOT}/tasks/:id/${action}`, handle(async (ops, identity, request) => ({ ok: true, task: await ops.tasks[action]((request.params as { id: string }).id, identity) })));
  app.post(`${ROOT}/tasks/:id/amend`, handle(async (ops, identity, request) => {
    const { note, ...patch } = request.body as Partial<TaskSpec> & { note: string };
    return { ok: true, task: await ops.tasks.amend((request.params as { id: string }).id, identity, patch, note) };
  }));
  app.post(`${ROOT}/tasks/:id/clarify`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Уточнение поручения");
    return { ok: true, task: await ops.tasks.clarify((request.params as { id: string }).id, identity, (request.body as { text?: unknown } | undefined)?.text) };
  }));
  app.post(`${ROOT}/tasks/:id/effects/:key`, handle(async (ops, identity, request) => {
    const { id, key } = request.params as { id: string; key: string }, body = request.body as { action: "begin" | "reconcile" | "not_performed"; note?: string };
    if (!["begin", "reconcile", "not_performed"].includes(body.action)) throw new AgentOpsError("BAD_REQUEST", "Нужно begin/reconcile/not_performed.");
    return { ok: true, ...await ops.tasks.effect(id, identity, key, body.action, body.note) };
  }));
  app.get(`${ROOT}/acceptor`, handle(async (ops, identity) => ({ ok: true, calibration: await ops.store.readState("acceptor-calibration", {}),
    tasks: ops.tasks.list({ limit: 300 }).filter(task => ops.tasks.canRead(task, identity)).slice(0, 100).map(task => ({ id: task.id, state: task.state, contract: task.contract, lastDecision: task.reviews?.at(-1), nextStep: task.nextStep })) })));

  app.post(`${ROOT}/acceptor/inspect`, handle(async (ops, identity, request, reply) => {
    const result = await ops.tasks.submit(identity, request.body as TaskSpec, { inspectExisting: true });
    return reply.code(result.deduplicated ? 200 : 202).send({ ok: true, ...result });
  }));

  const desktopProfiles = new WeakMap<AgentOps, DesktopMemoryProfile>();
  const desktopFor = (ops: AgentOps) => {
    let profile = desktopProfiles.get(ops);
    if (!profile) { profile = new DesktopMemoryProfile(ops.store); desktopProfiles.set(ops, profile); }
    return profile;
  };
  let desktopModeTransition: Promise<unknown> = Promise.resolve();
  const serializeDesktopMode = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = desktopModeTransition.then(fn, fn);
    desktopModeTransition = next.catch(() => undefined);
    return next;
  };
  app.get(`${ROOT}/desktop-memory`, handle(async (ops, identity) => {
    ownerOnly(identity, "Профили памяти");
    return { ok: true, ...await desktopFor(ops).status() };
  }));
  app.get(`${ROOT}/desktop-memory/launch-profiles`, handle(async (_ops, identity) => {
    ownerOnly(identity, "Профили запуска SnarkBridge");
    return { ok: true, ...readBridgeResourceProfiles() };
  }));
  app.put(`${ROOT}/desktop-memory/launch-profiles`, handle(async (_ops, identity, request) => {
    ownerOnly(identity, "Профили запуска SnarkBridge");
    return { ok: true, ...saveBridgeResourceProfiles(request.body) };
  }));
  app.put(`${ROOT}/desktop-memory`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Профили памяти");
    return { ok: true, preferences: await desktopFor(ops).configure(request.body) };
  }));
  app.post(`${ROOT}/desktop-memory/release`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Освобождение памяти");
    return serializeDesktopMode(async () => {
      const result = await desktopFor(ops).release(request.body);
      if (result.closed > 0) await ops.setManualMode(identity, { mode: "free" });
      return { ok: true, ...result };
    });
  }));
  app.post(`${ROOT}/desktop-memory/restore`, handle(async (ops, identity) => {
    ownerOnly(identity, "Восстановление приложений");
    return serializeDesktopMode(async () => {
      await ops.setManualMode(identity, { mode: "owner_busy" });
      return { ok: true, results: await desktopFor(ops).leave() };
    });
  }));
  function profileId(request: FastifyRequest): ComputerProfileId {
    const { id } = request.params as { id: string };
    if (!Object.hasOwn(COMPUTER_PROFILES, id)) throw new AgentOpsError("BAD_REQUEST", "Неизвестный профиль.", {}, 400);
    return id as ComputerProfileId;
  }
  const watching = (ops: AgentOps) => ({ rules: ops.modeState().appRules ?? {}, releaseIdleModels: ops.modeState().releaseIdleModels !== false, releases: ops.idleModelReleases() });
  app.get(`${ROOT}/mode/profiles`, handle(async (ops, identity) => {
    ownerOnly(identity, "Профили ресурсов");
    return { ok: true, profiles: computeProfiles(ops.modeState()), active: (await ops.mode()).profileId, watchedApps: ops.modeState().ownerApps, ...watching(ops) };
  }));
  app.put(`${ROOT}/mode/watched-apps`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Приложения владельца");
    const { apps, rules, releaseIdleModels } = (request.body ?? {}) as { apps?: unknown; rules?: unknown; releaseIdleModels?: unknown };
    if (apps === null) { await ops.setWatchedApps(identity, null); return { ok: true, watchedApps: ops.modeState().ownerApps, ...watching(ops) }; }
    const names = Array.isArray(apps) ? apps.map(app => typeof app === "string"
      ? app.trim().toLowerCase().replace(/\.exe$/, "").trim() : "") : undefined;
    if (!names || names.length > 50 || names.some(name => !/^[\p{L}\p{N} ._-]{1,64}$/u.test(name) || !/[\p{L}\p{N}_-]/u.test(name))) {
      throw new AgentOpsError("BAD_REQUEST", "Нужны имена процессов без путей.", {}, 400);
    }
    const kept: Record<string, AppRule> = {}, bad = () => new AgentOpsError("BAD_REQUEST", "Правило приложения: доли GPU и процессора от 1 до 100 и ожидание, пока программа открыта.", {}, 400);
    if (releaseIdleModels !== undefined && typeof releaseIdleModels !== "boolean" || rules !== undefined && (!rules || typeof rules !== "object" || Array.isArray(rules))) throw bad();
    for (const [name, value] of Object.entries((rules ?? {}) as Record<string, AppRule>)) {
      const share = (part: unknown) => part === undefined || typeof part === "number" && Number.isInteger(part) && part >= 1 && part <= 100;
      if (!names.includes(name) || !value || typeof value !== "object" || Object.keys(value).some(key => !["gpuPercent", "cpuPercent", "holdWhenOpen"].includes(key)) || !share(value.gpuPercent) || !share(value.cpuPercent) || value.holdWhenOpen !== undefined && typeof value.holdWhenOpen !== "boolean") throw bad();
      if (value.gpuPercent || value.cpuPercent || value.holdWhenOpen) kept[name] = { ...(value.gpuPercent ? { gpuPercent: value.gpuPercent } : {}), ...(value.cpuPercent ? { cpuPercent: value.cpuPercent } : {}), ...(value.holdWhenOpen ? { holdWhenOpen: true } : {}) };
    }
    await ops.setWatchedApps(identity, [...new Set(names)], { ...(rules !== undefined ? { rules: kept } : {}), ...(typeof releaseIdleModels === "boolean" ? { releaseIdleModels } : {}) });
    return { ok: true, watchedApps: ops.modeState().ownerApps, ...watching(ops) };
  }));

  function profileSettings(input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).some(key => !["minutes", "reserveRamMiB", "reserveVramMiB", "maxLight"].includes(key))) {
      throw new AgentOpsError("BAD_REQUEST", "Проверьте поля профиля.", {}, 400);
    }
    const body = input as { minutes?: number; reserveRamMiB?: number; reserveVramMiB?: number; maxLight?: number };
    const range = (val: unknown, max: number) => val === undefined || (typeof val === "number" && Number.isInteger(val) && val >= 0 && val <= max);
    if (body.minutes === undefined || !range(body.minutes, 10080) || !range(body.reserveRamMiB, 1048576) ||
        !range(body.reserveVramMiB, 1048576) || !range(body.maxLight, 64)) {
      throw new AgentOpsError("BAD_REQUEST", "Профиль требует целых неотрицательных значений в пределах шкалы.", {}, 400);
    }
    return { minutes: body.minutes, reserveRamMiB: body.reserveRamMiB, reserveVramMiB: body.reserveVramMiB, maxLight: body.maxLight };
  }
  app.put(`${ROOT}/mode/profiles/:id`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Профили ресурсов");
    await ops.setComputerProfile(identity, profileId(request), profileSettings(request.body));
    return { ok: true, profiles: computeProfiles(ops.modeState()), active: (await ops.mode()).profileId };
  }));
  /** Measured now, and what the dispatcher would answer under this profile. Changes nothing. */
  app.post(`${ROOT}/mode/profiles/:id/preview`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Профили ресурсов");
    const input = (request.body ?? {}) as { settings?: unknown };
    return { ok: true, preview: await ops.previewComputerProfile(identity, profileId(request), input.settings === undefined ? undefined : profileSettings(input.settings)) };
  }));
  app.post(`${ROOT}/mode/profiles/:id/apply`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Профили ресурсов");
    const input = request.body;
    if (input !== undefined && (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => key !== "settings"))) {
      throw new AgentOpsError("BAD_REQUEST", "Неверные параметры применения профиля.", {}, 400);
    }
    const settings = input && "settings" in input ? profileSettings(input.settings) : undefined;
    await ops.applyComputerProfile(identity, profileId(request), settings);
    return { ok: true, mode: await ops.mode() };
  }));

  app.put(`${ROOT}/mode`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Режим компьютера");
    const body = (request.body ?? {}) as { mode?: "owner_busy" | "background" | "free" | null; until?: string | null; minutes?: number };
    const mode = body.mode ?? null;
    if (mode !== null && !["owner_busy","background","free"].includes(mode)) throw new AgentOpsError("BAD_REQUEST", "Неизвестный режим.");
    const until = body.until ?? (body.minutes ? new Date(Date.now() + Math.min(7 * 24 * 60, body.minutes) * 60_000).toISOString() : null);
    if (until && !Number.isFinite(Date.parse(until))) throw new AgentOpsError("BAD_REQUEST", "Неверный срок режима.");
    return serializeDesktopMode(async () => {
      const desktop = desktopFor(ops);
      let desktopResults: string[] = [];
      if (mode === "free") {
        if (!until) desktopResults = await desktop.enter();
        await ops.setManualMode(identity, { mode, until });
      } else {
        if (mode === "owner_busy") await ops.setManualMode(identity, { mode, until });
        else await ops.setManualMode(identity, { mode: "owner_busy" });
        desktopResults = await desktop.leave();
        if (mode !== "owner_busy") await ops.setManualMode(identity, { mode, until });
      }
      return { ok: true, mode: await ops.mode(), desktopResults };
    });
  }));

  app.put(`${ROOT}/schedule`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Расписание");
    await ops.setSchedule(identity, ((request.body ?? {}) as { rules?: never[] }).rules ?? []);
    return { ok: true, schedule: ops.modeState().schedule, mode: await ops.mode() };
  }));

  app.put(`${ROOT}/limits`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Пределы режимов");
    await ops.setLimits(identity, (request.body ?? {}) as never);
    return { ok: true, limits: ops.modeState().limits };
  }));

  app.post(`${ROOT}/leases`, handle(async (ops, identity, request, reply) => {
    identified(identity);
    const body = (request.body ?? {}) as { class?: "heavy" | "light"; purpose?: string; vramMiB?: number; ramMiB?: number; cpuSlots?: number; diskHeavy?: boolean; runtimeId?: string; ttlMinutes?: number };
    const decision = await ops.acquireAgentLease(identity, { class: body.class === "heavy" ? "heavy" : "light", purpose: body.purpose?.slice(0, 200) || "agent work",
      vramMiB: body.vramMiB, ramMiB: body.ramMiB, cpuSlots: body.cpuSlots, diskHeavy: body.diskHeavy, runtimeId: body.runtimeId, ttlMs: body.ttlMinutes ? body.ttlMinutes * 60_000 : undefined });
    return decision.granted ? { ok: true, granted: true, lease: decision.lease } : reply.code(409).send({ ok: false, granted: false, waitFor: decision.waitFor, reason: decision.reason });
  }));

  app.post(`${ROOT}/leases/:id/heartbeat`, handle(async (ops, identity, request) => {
    identified(identity);
    const lease = ops.dispatcher.get((request.params as { id: string }).id);
    if (lease && lease.agentId !== identity.id && identity.kind !== "owner") throw new AgentOpsError("NOT_YOUR_LEASE", "Чужой резерв.", {}, 403);
    return { ok: ops.dispatcher.heartbeat((request.params as { id: string }).id) };
  }));
  app.delete(`${ROOT}/leases/:id`, handle(async (ops, identity, request) => { identified(identity); return { ok: ops.releaseAgentLease(identity, (request.params as { id: string }).id) }; }));

  app.get(`${ROOT}/agents`, handle(async (ops, identity) => { ownerOnly(identity, "Список агентов"); return { ok: true, agents: ops.registry.list(), policies: ops.registry.policyDocument() }; }));

  // Limits and outages are tested by simulation; real subscriptions are never exhausted on purpose.
  app.post(`${ROOT}/simulate`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Симуляции");
    const body = (request.body ?? {}) as { executor?: string; failure?: FailureClass; seconds?: number };
    if (!body.executor || !ops.adapters.some(adapter => adapter.id === body.executor)) throw new AgentOpsError("BAD_REQUEST", "Неизвестный исполнитель.", {}, 400);
    const failure = body.failure ?? "quota_exhausted";
    const seconds = Math.min(3600, Math.max(5, body.seconds ?? 300));
    ops.ledger.recordFailure(body.executor, { class: failure, message: `Симуляция: ${failure}`, resetsAt: new Date(Date.now() + seconds * 1000).toISOString(), source: "simulation", simulated: true });
    if (failure === "auth") ops.ledger.recordAuth(body.executor, "not_logged_in", "simulation", "Симуляция ошибки авторизации");
    ops.tasks.kick();
    return { ok: true, ledger: ops.ledger.view(body.executor) };
  }));

  app.delete(`${ROOT}/simulate/:executor`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Симуляции");
    const executor = (request.params as { executor: string }).executor;
    ops.ledger.clearSimulation(executor);
    if (ops.ledger.view(executor).auth.source === "simulation") ops.ledger.recordAuth(executor, "unknown", "simulation-cleared");
    await ops.tasks.refreshExecutorProbes(true);
    ops.tasks.kick();
    return { ok: true, ledger: ops.ledger.view(executor) };
  }));
}

function header(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function sameSecret(given: string | undefined, expected: string | undefined): boolean {
  const secret = expected?.trim();
  if (!given || !secret) return false;
  const a = Buffer.from(given), b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}
