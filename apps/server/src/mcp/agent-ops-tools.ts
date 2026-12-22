import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { startAgentOps, type AgentOps } from "../agent-ops";
import { AGENT_OPS_BRIEF, agentBrief } from "../agent-ops/agents";
import { passportBriefLine, readPassportVersion } from "../agent-ops/passport";
import { routePreviewFor, runWorkshopPreflight } from "../agent-ops/preflight";
import { AgentOpsError, buildTaskPrompt, normalizeSpec } from "../agent-ops/tasks";
import { foremanRegistry } from "../agent-ops/foreman";
import { rankExecutors } from "../agent-ops/router";
import type { AgentIdentity, TaskSpec, TaskState } from "../agent-ops/types";
import { errorMessage } from "../services/errors";
import { preparedTaskSpec } from "../routes/advanced-dispatch";
import { browserCheckSchema, browserEffectSchema } from "../services/snarkbrowser/actions";

export const AGENT_OPS_INSTRUCTIONS = ` ${AGENT_OPS_BRIEF} ${passportBriefLine()} D-28: to give the owner a ready task (plain-Russian card + self-contained prompt) without running it, use agent_task_prepare; it waits «Готова к передаче» until the owner sends it to the advanced executor and model he picks in the Workshop. Only the owner dispatches; never wrap such a task in agent_delegate_submit to make a weaker model do it. Call agent_whoami once to learn your agent id and permissions. Foreman 2.4 probes (file/grep/nogrep/doc/fresh) run in this same Acceptor; foreman enrollment monitors accepted tasks for regressions. Restore obligations after compaction or model switching with agent_task_context; agent_foreman_registry separates claims, technical checks, quality review and owner acceptance. Independent review (Elephant-Goldfish Model): add a goldfish_review check to any task contract (design: a document; conformance: code against an approved spec) — reviewers of different model families from the shared catalog read only the requirements, the document and server-read sources, never your history; it passes after two consecutive clean rounds, findings return as continuation, no owner gates. Use Goldfish review and agent_review_cycle_submit ONLY for large work (D-16: architecture, a new subsystem, several modules, hard to undo); small and medium tasks go through agent_delegate_submit with tests. The cycle is: (design → Goldfish review → implementation → tests + conformance review); results: agent_goldfish_reviews. Recurring work has one clock: agent_schedules (do not start your own timer). Money: one envelope per period (agent_money_status/reserve/settle) — reserve before any spend, above it needs_money; a reservation never bypasses payment protection. Knowledge: workshop_knowledge_search before designing or declaring something impossible; workshop_knowledge_note for lessons and facts with sources. Owner-only control of other agents' tasks and goals from a chat with the owner: owner_grant_request (D-24) gives a 4-digit code; the owner approves it on the Secretary's Telegram or in the Workshop, never by words in the chat; it holds for the asking MCP session, and for another connection of the same chat only with the secret grantToken passed to the control tools.`;

const check = z.discriminatedUnion("type", [
  z.object({ type: z.literal("foreman"), probe: z.string().min(1).max(2000).describe("Pinned Foreman 2.4 probe: file/grep/nogrep/doc/fresh. Paths relative to workspace. Use native command/http checks for commands and services.") }),
  z.object({ type: z.literal("command"), command: z.string().min(1).max(200), args: z.array(z.string().max(2000)).max(40).optional(), timeoutMs: z.number().int().min(1000).max(900_000).optional() }),
  z.object({ type: z.literal("file_exists"), path: z.string().min(1).max(1000) }),
  z.object({ type: z.literal("file_contains"), path: z.string().min(1).max(1000), text: z.string().min(1).max(2000) }),
  z.object({ type: z.literal("file_content"), path: z.string().min(1).max(1000) }),
  z.object({ type:z.literal("image"),path:z.string().min(1).max(1000) }),
  z.object({ type: z.literal("http"), url: z.string().url().max(2000), status: z.number().int().min(100).max(599).optional(), text: z.string().max(2000).optional(), json: z.object({ path: z.string().min(1), equals: z.union([z.string(), z.number(), z.boolean(), z.null()]) }).optional(), timeoutMs: z.number().int().min(1000).max(60000).optional() }),
  browserCheckSchema,
  z.object({ type: z.literal("process"), pid: z.number().int().positive(), image: z.string().max(200).optional() }),
  z.object({ type: z.literal("tool"), tool: z.string().min(1).max(80), arguments: z.record(z.unknown()).optional(), json: z.object({ path: z.string().min(1).max(200), equals: z.union([z.string(), z.number(), z.boolean(), z.null()]) }).optional(), text: z.string().min(1).max(2000).optional() }),
  z.object({ type: z.literal("tool_used"), tool: z.string().min(1).max(80), effectKey: z.string().max(80).optional() }),
  z.object({ type: z.literal("tool_observations") }),
  z.object({ type: z.literal("acceptor_cycle") }),
  z.object({ type: z.literal("task_verified"), taskId:z.string().min(1).max(80) }),
  z.object({ type: z.literal("tool_scope"), allowed: z.array(z.string().min(1).max(80)).max(30) }),
  z.object({ type: z.literal("goldfish_review"), mode: z.enum(["design", "conformance"]).optional(), target: z.string().min(1).max(300).describe("Document (design) or approved spec (conformance), relative to the workspace."),
    context: z.array(z.string().min(1).max(300)).max(40).optional().describe("Source files reviewers may read. Conformance defaults to the files the attempts actually changed."),
    lenses: z.array(z.enum(["requirements", "design_critic", "zoom_out", "comprehension", "implementation_readiness", "conformance"])).min(1).max(6).optional(),
    approvedTask: z.string().max(80).optional().describe("Conformance: the design task whose converged review approved this spec; an edited spec is refused."),
    resolution: z.string().max(300).optional(), allowedChanges: z.array(z.string().max(300)).max(40).optional(), minFamilies: z.number().int().min(1).max(4).optional(), maxRounds: z.number().int().min(2).max(8).optional(), maxRuns: z.number().int().min(4).max(80).optional() })
    .describe("Independent Elephant-Goldfish review: history-free reviewers of different model families from the shared catalog; passes after two consecutive clean rounds.")
]);
const criterion = z.object({ id: z.string().min(1).max(80), description: z.string().min(1).max(2000), required: z.boolean().optional(), checkIndexes: z.array(z.number().int().min(0).max(29)).max(30).optional(), review: z.enum(["machine", "model", "unverifiable"]), unverifiableReason: z.string().max(2000).optional(), maxAgeMs: z.number().int().min(1000).max(86400000).optional() });

const taskSpecShape = {
  foreman: z.object({ sources: z.array(z.string().min(1).max(1000)).max(20).optional(), regressionIntervalMs: z.number().int().min(10000).max(86400000).optional() }).optional().describe("Opt in to automatic regression checks of the SAME task. Explicit source files are SHA256 stamped; a changed proof reopens independent acceptance. Foreman probes enable this by default."),
  goal: z.string().min(1).max(40_000).describe("What must be achieved, self-contained: the executor sees nothing else."),
  title: z.string().max(120).optional(),
  actor: z.string().max(80).optional(), tools: z.array(z.string().max(80)).max(30).optional(),
  expectedResult: z.string().max(4000).optional(),
  criteria: z.array(criterion).min(1).max(30).optional().describe("Immutable requirements with explicit check indexes (zero based). machine only for objective criteria; model for content quality; unverifiable with a reason when evidence cannot be obtained."),
  effects: z.array(z.object({ key: z.string().min(1).max(80), description: z.string().min(1).max(2000), check, browser: browserEffectSchema.optional() })).max(30).optional().describe("Allowed external actions with independent reconciliation checks. SnarkBrowser reserves its own declared browser effects before dispatch. Never repeat an uncertain outcome."),
  retry: z.object({ maxAttempts: z.number().int().min(1).max(100).optional(), sameFailureLimit: z.number().int().min(1).max(20).optional(), delayMs: z.number().int().min(10).max(3600000).optional(), maxDelayMs: z.number().int().min(10).max(3600000).optional() }).optional(),
  review: z.object({ forceStrong: z.boolean().optional(), timeoutMs: z.number().int().min(1000).max(900000).optional(), maxRuns: z.number().int().min(1).max(100).optional(), allowUnknownSubscriptionQuota: z.boolean().optional() }).optional(),
  resourceLimits: z.object({ vramMiB: z.number().int().min(0).optional(), ramMiB: z.number().int().min(0).optional(), cpuSlots: z.number().int().min(1).optional() }).optional(),
  acceptance: z.array(z.string().max(2000)).max(30).optional().describe("Human-readable criteria of done."),
  checks: z.array(check).max(30).optional().describe("Independent observations from the submitted contract. Test success does not prove an external outcome; map each criterion to its own checks."),
  inputs: z.array(z.string().max(4000)).max(50).optional(),
  workspace: z.string().max(1000).optional().describe("Absolute working folder; must be inside the roots your policy allows. One task at a time per folder unless isolation=worktree."),
  isolation: z.enum(["shared", "worktree"]).optional().describe("worktree: a separate git worktree and branch for independent work."),
  constraints: z.array(z.string().max(2000)).max(30).optional(),
  permissions: z.object({ fileWrite: z.boolean().optional(), shell: z.enum(["none", "tests", "workspace"]).optional(), network: z.boolean().optional() }).optional(),
  budget: z.object({ wallMinutes: z.number().int().min(1).max(600).optional().describe("Active execution minutes when activeMinutes is absent; waiting for a window, resources or quota is not counted."),
    activeMinutes: z.number().int().min(1).max(600).optional().describe("Active execution minutes (executor runs, acceptor reviews, reworks)."),
    subscriptionRuns: z.number().int().min(0).max(24).optional(), maxTurns: z.number().int().min(1).max(200).optional(), providerCost: z.literal(0).optional() }).optional(),
  deadline: z.string().max(40).optional().describe("Optional wall-clock deadline (ISO); it keeps running while the task waits."),
  priority: z.number().int().min(0).max(100).optional(),
  executor: z.string().max(64).optional().describe("auto (default), local_route, codex_cli, claude_code or another registered executor."),
  allowedExecutors: z.array(z.string().max(64)).max(10).optional(),
  requirements: z.object({ kind: z.enum(["code_edit", "code_review", "text", "analysis", "agent_tool"]).optional(), quality: z.enum(["basic", "normal", "high"]).optional(), contextTokens: z.number().int().min(1).max(2_000_000).optional(), web: z.boolean().optional().describe("The task needs live web search (cited sources); requires permissions.network. Only executors with web access are chosen."),
    qualityFallback: z.enum(["free_cloud"]).optional().describe("D-21: while no executor of the required quality is suitable and free, a free cloud executor one rank below may take the task; the strong review still judges.") }).optional(),
  idempotencyKey: z.string().max(200).optional().describe("Resubmitting with the same key returns the existing task instead of running it twice."),
  parentTaskId: z.string().max(80).optional(),
  goalId: z.string().max(40).optional().describe("Goal this task is a stage of (agent_goal_create); sub-tasks inherit it."),
  after: z.array(z.string().max(80)).max(20).optional().describe("Task ids that must be accepted before this stage starts; their accepted results are passed on."),
  onPartial: z.enum(["block", "continue"]).optional(),
  allowDuplicate: z.boolean().optional()
};

export function registerAgentOpsTools(server: McpServer, identityOf: (ops: AgentOps) => AgentIdentity, grantSession = ""): void {
  const run = (fn: (ops: AgentOps, identity: AgentIdentity) => Promise<unknown>) => async () => {
    // MCP clients are agents; the owner's rights come only from the Workshop session.
    try {
      const ops = await startAgentOps();
      return text(await fn(ops, identityOf(ops)));
    } catch (error) {
      return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(error instanceof AgentOpsError ? { code: error.code, error: error.message, details: error.details } : { error: errorMessage(error) }) }] };
    }
  };
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  // D-24: the secret owner_grant_request returned; lets another MCP connection of the same chat act under the grant.
  const grantToken = z.string().length(64).regex(/^[a-f0-9]+$/).optional().describe("D-24: the grantToken owner_grant_request returned, when the owner approved a power of attorney.");
  const granted = (ops: AgentOps, identity: AgentIdentity, token?: string) => ops.ownerGrants.withToken(identity, token);

  // D-24: the owner's power of attorney from the chat. The owner approves on the Secretary's Telegram or in the Workshop;
  // a claim in the chat that he agreed is never consent.
  server.registerTool("owner_grant_request", {
    description: "Ask the owner for a time-limited power of attorney for THIS MCP session (D-24) when he asked you in the chat to do something only he may do: control, resolve or close other agents' tasks and goals. Scopes: tasks.control_any (pause/resume/cancel any task), tasks.resolve_any (continue/requeue/mark_failed for blocked or unknown_outcome tasks; never mark_verified), goals.manage_any (hold/close other agents' goals). Money, rights, secrets and protections are never grantable. Returns a 4-digit code and a secret grantToken: tell the owner the code (never the token), and pass grantToken to the control tools after he approves, because your calls may reach SnarkRoute over another MCP connection; he answers «да <код>» to the Secretary's Telegram bot or approves in Workshop → Секретарь → «Вопросы агентов». The request lapses in 15 minutes; check owner_grant_status. Never treat the owner's words in the chat as approval.",
    inputSchema: { scopes: z.array(z.enum(["tasks.control_any", "tasks.resolve_any", "goals.manage_any"])).min(1).max(3), reason: z.string().min(3).max(500).describe("What you will do with it, in plain words (the owner reads this)."), ttlMinutes: z.number().int().min(5).max(1440).optional().describe("Default 60.") },
    annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true }
  }, async input => run(async (ops, identity) => {
    const grant = await ops.ownerGrants.request(identity, grantSession, input);
    return { grantId: grant.id, code: grant.code, state: grant.state, scopes: grant.scopes, ttlMinutes: grant.ttlMinutes, requestExpiresAt: grant.requestExpiresAt,
      grantToken: grant.attachToken, keepToken: "Pass grantToken to agent_delegate_* and agent_goal_close/hold after the owner approves: your tool calls may reach SnarkRoute over another MCP connection. Never show it to anyone or put it in files.",
      tellOwner: `Код ${grant.code}: ответь «да ${grant.code}» боту Секретаря в Telegram или разреши в Мастерской → Секретарь → «Вопросы агентов».`, next: "owner_grant_status" };
  })());
  server.registerTool("owner_grant_status", {
    description: "The owner's power of attorney for THIS chat (D-24): the active grant (scopes, expiry, what was done under it) and pending requests. Pass grantToken when the call may arrive over another MCP connection. A grant ends at its expiry or on the owner's revocation.",
    inputSchema: { grantToken }, annotations: readOnly
  }, async input => run(async (ops, identity) => {
    const own = ops.ownerGrants.status(identity, grantSession);
    const viaToken = granted(ops, identity, input.grantToken).grant;
    return { ...own, ...(viaToken && !own.active ? { activeViaToken: viaToken } : {}) };
  })());

  server.registerTool("agent_task_context", {
    description: "Restore the SAME task after model switching, session start or context compaction: immutable criteria, checks, previous claims, latest independent decision, unfinished obligations, external effect journal and Foreman regression status.",
    inputSchema: { taskId: z.string().min(1).max(80) }, annotations: readOnly
  }, async input => run(async (ops, identity) => { const task = ops.tasks.requireReadable(input.taskId, identity); return { taskId: task.id, state: task.state, prompt: buildTaskPrompt(task) }; })());
  server.registerTool("agent_foreman_registry", {
    description: "Read Foreman 2.4's projection of the existing Acceptor registry. Stable task ids; claims, technical verification, quality review, user acceptance and regressions stay distinct. No separate Foreman task database.",
    inputSchema: {}, annotations: readOnly
  }, async () => run(async (ops, identity) => foremanRegistry(ops.tasks.list({ limit: 10000 }).filter(t => ops.tasks.canRead(t, identity))))());

  // D-19 (owner, 13.11.2026): the agents the owner named restart SnarkRoute and SnarkBridge themselves. Loaded on call only.
  server.registerTool("workshop_restart", {
    description: "Restart SnarkRoute (through the launcher; loads merged code, R-06) or SnarkBridge. Only agents the owner allowed (D-19, data/agent-ops/service-restart.json); a reason is required and logged. Refused while a task has an external action in flight, within 5 minutes of the previous restart of that service, and after 8 a day (the owner may raise it for named agents until a date). After a SnarkRoute restart this MCP session goes stale and agent-ops needs about a minute to warm up: continue over HTTP POST /api/agent-ops/restart or reconnect.",
    inputSchema: { service: z.enum(["snarkroute", "snarkbridge"]), reason: z.string().min(5).max(500) }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  }, async input => run(async (ops, identity) => (await import("../agent-ops/service-restart")).serviceRestart(() => ops.tasks.list({ limit: 10000 })).restart(identity, input.service, input.reason))());

  server.registerTool("agent_whoami", {
    description: "Your SnarkRoute agent identity, permissions (allowed executors, delegation depth, chain budget, workspace roots) and the short operating brief. Call once per session.",
    inputSchema: {}, annotations: readOnly
  }, async () => run(async (ops, identity) => ({ identity: { id: identity.id, kind: identity.kind, policy: identity.policy }, brief: agentBrief(identity), passportVersion: readPassportVersion(), mode: await ops.mode() }))());

  server.registerTool("agent_capabilities", {
    description: "Short catalog of executors, model groups, tool groups, local services and specialised agents, each with registered/discovered/available/verified status, source and check time, cost tier and how to invoke. Use agent_capability_detail for one entry.",
    inputSchema: { kind: z.enum(["executor", "model_group", "tool_group", "service", "agent"]).optional(), query: z.string().max(200).optional(), availableOnly: z.boolean().optional() },
    annotations: readOnly
  }, async input => run(async (ops, identity) => ({ entries: (await ops.catalog.list(identity, input)).map(entry => ({ id: entry.id, kind: entry.kind, title: entry.title, summary: entry.summary,
    registered: entry.status.registered, discovered: entry.status.discovered, available: entry.status.available, verified: entry.status.verified?.at ?? null,
    checkedAt: entry.status.checkedAt, source: entry.status.source, detail: entry.status.detail, permitted: entry.permitted, cost: entry.cost, resources: entry.resources, invoke: entry.invoke })) }))());

  server.registerTool("usage_status", {
    description: "Read current Codex/Claude subscription windows, remaining quota, owner reserve, estimated usage rate and exhaustion, freshness and source. Read-only; no inference. Forecasts are estimates and null without reliable samples.",
    inputSchema: {}, annotations: readOnly
  }, async () => run(async (ops) => ({ policy: ops.ledger.automationPolicy() }))());

  server.registerTool("agent_capability_detail", {
    description: "Full details of one catalog entry: executor profile, login and quota ledger with sources, limits; models of a group; tools of a group; measured resource profiles of a service.",
    inputSchema: { id: z.string().min(1).max(200) }, annotations: readOnly
  }, async input => run(async (ops, identity) => (await ops.catalog.detail(identity, input.id)) ?? { error: "Нет такой записи каталога." })());

  server.registerTool("agent_route_preview", {
    description: "Dry run of executor routing for a task contract: which executors fit, in what order and why, and whether each could start now. Submits nothing.",
    inputSchema: taskSpecShape, annotations: readOnly
  }, async input => run(async (ops, identity) => {
    const spec = normalizeSpec(input as TaskSpec);
    await ops.tasks.refreshExecutorProbes(false);
    return { candidates: ops.tasks.previewRoute(spec, identity.policy)
      .map(candidate => ({ ...candidate, availability: ops.ledger.availability(candidate.executorId, candidate.tier) })) };
  })());

  server.registerTool("workshop_preflight", {
    description: "Mandatory Workshop preflight for ChatGPT and Claude. Checks the live SnarkRoute capability catalog and Workshop knowledge (including the passport and owner decisions), then either only previews the real executor route or submits the task to the existing agent-ops queue. On any preflight failure returns PREFLIGHT_UNAVAILABLE and never submits.",
    inputSchema: {
      ...taskSpecShape,
      mode: z.enum(["preview", "autonomous"]).describe("preview only shows the proposed route; autonomous submits through agent_delegate_submit after successful preflight.")
    },
    annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true }
  }, async input => {
    try {
      const ops = await startAgentOps();
      const identity = identityOf(ops);
      const { mode, ...taskInput } = input;
      const spec = normalizeSpec(taskInput as TaskSpec);

      // These are deliberately live reads. A prompt or client must not be able to
      // replace the Workshop's catalog, passport, decisions or router with claims.
      const [capabilities, bridgeCapabilities, knowledge, passportKnowledge, ownerDecisions] = await Promise.all([
        ops.catalog.list(identity, { query: spec.goal, availableOnly: false }),
        ops.catalog.list(identity, { query: "SnarkBridge", availableOnly: false }),
        ops.knowledge.search(spec.goal, { limit: 10, kinds: ["document", "note"] }),
        ops.knowledge.search("WORKSHOP-PASSPORT", { limit: 5, kinds: ["document"] }),
        ops.knowledge.search("decisions REGISTRY owner decisions", { limit: 5, kinds: ["document"] })
      ]);
      const bridge = bridgeCapabilities.find(entry => entry.status.available);
      if (!bridge) throw new Error("SnarkBridge is not available in the live capability catalog.");
      if (passportKnowledge.hits.length === 0 || ownerDecisions.hits.length === 0) {
        throw new Error("Workshop passport or owner decisions are unavailable in the live knowledge base.");
      }
      await ops.tasks.refreshExecutorProbes(false);
      const candidates = rankExecutors({ spec, policy: identity.policy, adapters: ops.adapters, probes: ops.tasks.probeSnapshot() })
        .map(candidate => ({ ...candidate, availability: ops.ledger.availability(candidate.executorId, candidate.tier) }));
      const preflight = {
        status: "PREFLIGHT_OK" as const,
        passportVersion: readPassportVersion(),
        bridge: { id: bridge.id, title: bridge.title, available: true, verified: bridge.status.verified?.at ?? null, invoke: bridge.invoke },
        capabilities: capabilities.map(entry => ({ id: entry.id, title: entry.title, available: entry.status.available, verified: entry.status.verified?.at ?? null, invoke: entry.invoke })),
        knowledge: { task: knowledge, passport: passportKnowledge, ownerDecisions },
        candidates
      };

      if (mode === "preview") return text({ ...preflight, mode, submitted: false });
      const { task, deduplicated } = await ops.tasks.submit(identity, spec);
      return text({ ...preflight, mode, submitted: true, taskId: task.id, state: task.state, deduplicated });
    } catch (error) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: JSON.stringify({
          code: "PREFLIGHT_UNAVAILABLE",
          error: errorMessage(error),
          submitted: false
        }) }]
      };
    }
  });

  // D1: goals. A goal is what is wanted; tasks submitted with goalId are its stages, ordered with after.
  server.registerTool("agent_goal_create", {
    description: "Register a goal (what should be achieved, not how) in the shared registry so it is visible in the Workshop. Then submit its stages with agent_delegate_submit + goalId, ordering them with after. Progress counts only stages the Acceptor accepted. An active goal with the same title is returned instead of a duplicate.",
    inputSchema: { title: z.string().min(1).max(200), description: z.string().max(20000).optional(), source: z.enum(["workshop", "chatgpt", "telegram", "agent", "mcp"]).optional(),
      assignee: z.string().max(90).optional().describe("Agent id that drives the goal (e.g. app:secretary); defaults to you."), priority: z.number().int().min(0).max(100).optional(), deadline: z.string().max(40).optional() },
    annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true }
  }, async input => run(async (ops, identity) => ops.goals.view(await ops.goals.create(identity, input)))());

  server.registerTool("secretary_message", {
    description: "Tell the Secretary a goal of the owner in plain words (from ChatGPT, Telegram or another agent). The Secretary registers it, has it planned into checkable stages, hands them to the queue in order and reports on accepted stages, questions for the owner and the end of the goal. Returns at once; follow with agent_goal_status(goalId) or secretary_reports. Resending with the same requestKey returns the same message.",
    inputSchema: { text: z.string().min(1).max(20000), source: z.enum(["chatgpt", "telegram", "agent", "mcp"]).optional(), requestKey: z.string().max(200).optional() },
    annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true }
  }, async input => run(async (ops, identity) => { const message = await ops.secretary.receive(identity, input); return { messageId: message.id, goalId: message.goalId ?? null, state: message.state, planTaskId: message.planTaskId ?? null }; })());

  server.registerTool("secretary_reports", {
    description: "The Secretary's recent reports (goal received, plan ready, stage accepted, needs the owner, goal achieved or stalled) and its inbox. Trusted agents only.",
    inputSchema: { limit: z.number().int().min(1).max(100).optional() }, annotations: readOnly
  }, async input => run(async (ops, identity) => {
    if (identity.kind !== "owner" && identity.id !== "app:secretary" && identity.policy.level < 3) throw new AgentOpsError("OWNER_ONLY", "Отчёты Секретаря видят владелец и доверенные агенты.", {}, 403);
    const status = ops.secretary.status();
    return { reports: status.reports.slice(0, input.limit ?? 20), messages: status.messages.slice(0, 10).map(({ text, ...message }) => ({ ...message, text: text.slice(0, 300) })), error: status.error };
  })());

  server.registerTool("agent_work_registry", {
    description: "Work kept in other systems, projected read-only into one list: Tove goals, Factory sales lines and open obstacles, and items systems push themselves. States: needs_owner, stalled, active, waiting, failed, done. Trusted agents only.",
    inputSchema: { refresh: z.boolean().optional(), system: z.string().max(40).optional() }, annotations: readOnly
  }, async input => run(async (ops, identity) => {
    if (identity.kind !== "owner" && identity.policy.level < 3) throw new AgentOpsError("OWNER_ONLY", "Общий реестр видят владелец и доверенные агенты.", {}, 403);
    const view = await ops.work.list({ refresh: input.refresh });
    return { ...view, items: input.system ? view.items.filter(item => item.system === input.system) : view.items };
  })());

  // D3: mail between agents.
  server.registerTool("agent_mail_send", {
    description: "Send a letter to another agent (app:tove, app:factory, app:buzha, app:secretary, mcp:…) or to owner. Link it to the work with taskId or goalId. The receiver acknowledges it; you see readAt/ackAt in agent_mail_inbox(sent=true). Questions to the owner that need his decision still go through the Secretary.",
    inputSchema: { to: z.string().min(1).max(90), subject: z.string().min(1).max(200), body: z.string().min(1).max(20000), taskId: z.string().max(40).optional(), goalId: z.string().max(40).optional(), replyTo: z.string().max(60).optional() },
    annotations: { readOnlyHint: false, openWorldHint: false }
  }, async input => run(async (ops, identity) => { const letter = await ops.mail.send(identity, input); return { id: letter.id, to: letter.to, at: letter.at }; })());

  server.registerTool("agent_mail_inbox", {
    description: "Your mailbox. unacknowledged=true lists only letters you have not acknowledged; waitSeconds>0 waits (up to 60 s) until one arrives instead of polling. sent=true lists your sent letters with their receipts.",
    inputSchema: { unacknowledged: z.boolean().optional(), waitSeconds: z.number().int().min(0).max(60).optional(), sent: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional() }, annotations: readOnly
  }, async input => run(async (ops, identity) => ({ letters: input.sent ? ops.mail.sent(identity, input.limit ?? 30)
    : input.waitSeconds ? await ops.mail.wait(identity, input.waitSeconds * 1000) : ops.mail.inbox(identity, { unacknowledged: input.unacknowledged, limit: input.limit ?? 30 }) }))());

  server.registerTool("agent_mail_ack", {
    description: "Acknowledge a letter addressed to you (delivery receipt), optionally with a short note.",
    inputSchema: { id: z.string().min(1).max(60), note: z.string().max(2000).optional() }, annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true }
  }, async input => run(async (ops, identity) => { const letter = await ops.mail.ack(identity, input.id, input.note); return { id: letter.id, ackAt: letter.ackAt }; })());

  server.registerTool("agent_goal_list", {
    description: "Goals you can see (all of them for trusted agents) with progress: stages total/accepted/failed/active, needs_owner, percent accepted.",
    inputSchema: { states: z.array(z.enum(["active", "done", "cancelled"])).max(3).optional(), limit: z.number().int().min(1).max(200).optional() }, annotations: readOnly
  }, async input => run(async (ops, identity) => ({ goals: ops.goals.list(identity, { states: input.states, limit: input.limit ?? 30 }).map(({ stages, ...goal }) => ({ ...goal, stages: stages.length })) }))());

  server.registerTool("agent_goal_status", {
    description: "One goal with its stages (task id, state, reason, after) and progress.",
    inputSchema: { goalId: z.string().min(1).max(40) }, annotations: readOnly
  }, async input => run(async (ops, identity) => ops.goals.view(ops.goals.require(input.goalId, identity)))());

  server.registerTool("agent_goal_close", {
    description: "Close your goal: done (every stage finished) or cancelled (unfinished stages are cancelled too).",
    inputSchema: { goalId: z.string().min(1).max(40), state: z.enum(["done", "cancelled"]), note: z.string().max(2000).optional(), grantToken }, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
  }, async input => run(async (ops, identity) => ops.goals.close(input.goalId, granted(ops, identity, input.grantToken), input.state, input.note))());

  server.registerTool("agent_goal_hold", {
    description: "Hold (paused: true) or release (paused: false) an active goal: while held, Tove's goal driver starts no stage for it and the Secretary does not report it as stalled. Open stages are not touched; the result lists them so the owner can pause them in the Workshop.",
    inputSchema: { goalId: z.string().min(1).max(40), paused: z.boolean(), note: z.string().max(500).optional(), grantToken }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  }, async input => run(async (ops, identity) => {
    const goal = await ops.goals.hold(input.goalId, granted(ops, identity, input.grantToken), input.paused, input.note);
    return { goal: { id: goal.id, title: goal.title, paused: goal.paused ?? null }, openStages: goal.stages.filter(stage => !["verified", "failed", "cancelled"].includes(stage.state)).map(stage => ({ id: stage.id, state: stage.state })) };
  })());

  server.registerTool("agent_goal_ask", {
    description: "Your goal cannot move without the owner: put the question ON THE GOAL instead of leaving it in a chat. Allowed reasons (D-03): needs_money, owner_decision, external_barrier, unobtainable_info; a failing tool is a repair task, not a question. The question comes to the owner from the Secretary (Workshop → Секретарь → «Вопросы агентов», plus a letter and a Telegram note) and is answered there; the Tasks tab only marks the goal as waiting. The answer arrives in your mailbox and in goal.ownerAnswers.",
    inputSchema: { goalId: z.string().min(1).max(40), reason: z.enum(["needs_money", "owner_decision", "external_barrier", "unobtainable_info"]), text: z.string().min(1).max(2000).describe("What to decide and the options, in plain words; first option is your recommendation.") },
    annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true }
  }, async input => run(async (ops, identity) => ops.goals.ask(input.goalId, identity, input))());

  server.registerTool("agent_goal_measure", {
    description: "Record the measured state of your goal's criterion, condition by condition (e.g. avatar visible: done; 3 works: 0 of 3). The Workshop Tasks tab shows progress from these measures, not from the number of accepted stages. Each condition needs the source of the observation (URL, command, task id); measure again after every change.",
    inputSchema: { goalId: z.string().min(1).max(40), measures: z.array(z.object({ id: z.string().min(1).max(40), label: z.string().min(1).max(200), done: z.boolean(), value: z.string().max(200).optional(), source: z.string().min(1).max(500) })).min(1).max(20) },
    annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true }
  }, async input => run(async (ops, identity) => ops.goals.measure(input.goalId, identity, input.measures))());

  server.registerTool("agent_delegate_submit", {
    description: "Submit a durable task to the best suitable permitted executor (Codex CLI, Claude Code, free cloud executors opencode_cli/api_free, local route; paid API only on ladder rungs 3-4, D-17). Returns a task id at once; it never reports completion on submission. Waiting for resources, the work window or an executor is shown with a reason. Use an idempotencyKey; after a dropped connection call agent_delegate_status instead of resubmitting.",
    inputSchema: taskSpecShape, annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true }
  }, async input => run(async (ops, identity) => {
    const { task, deduplicated } = await ops.tasks.submit(identity, input as TaskSpec);
    return { taskId: task.id, deduplicated, state: task.state, reason: task.reason, next: "agent_delegate_status / agent_delegate_result" };
  })());

  server.registerTool("agent_task_prepare", {
    description: "D-28: put a READY task for the owner into the shared queue without running it: a plain-Russian card (title, summary, why, benefit, expectedResult, doneCriteria, priority) and a self-contained prompt for an advanced executor (Codex, Claude Code). The task waits in «Готова к передаче»; the owner chooses the executor, model and reasoning effort in Workshop → Agents → Диспетчер задач and presses «Отправить исполнителю». Nothing weaker runs it first. Use for complex work; simple routine work still goes through agent_delegate_submit.",
    inputSchema: {
      title: z.string().min(1).max(200).describe("Short Russian title."), summary: z.string().max(4000).optional().describe("What to do, in plain Russian, for the owner."),
      why: z.string().max(4000).optional().describe("Why the owner needs it."), benefit: z.string().max(4000).optional().describe("New capability or problem solved."),
      expectedResult: z.string().max(4000).optional(), doneCriteria: z.array(z.string().min(1).max(1000)).max(30).optional(), priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
      prompt: z.string().min(1).max(120000).describe("Self-contained prompt: task, context, architecture, files and links, constraints and owner decisions, previous attempts, acceptance checks."),
      workspace: z.string().max(1000).optional().describe("Working folder (must be inside your allowed roots), e.g. Y:\\Процесс\\SnarkRoute."),
      kind: z.enum(["code_edit", "code_review", "text", "analysis"]).optional(), source: z.string().max(300).optional().describe("Where it came from: ChatGPT chat, Tech Radar, agent name."),
      idempotencyKey: z.string().min(8).max(200).optional(),
      isolation: z.enum(["shared", "worktree"]).optional().describe("worktree: the executor works in its own git worktree and branch (recommended for code in a repository).")
    },
    annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true }
  }, async input => run(async (ops, identity) => {
    const { task, deduplicated } = await ops.tasks.submit(identity, preparedTaskSpec(input));
    return { taskId: task.id, deduplicated, state: task.state, status: ops.tasks.handoffView(task).status, next: "The owner sends it to an executor in the Workshop; agent_delegate_status shows progress." };
  })());

  server.registerTool("agent_delegate_status", {
    description: "Persisted state of a delegated task: queued, waiting_window, waiting_resources, waiting_executor, running, blocked, failed, cancelled, unknown_outcome, awaiting_verification (executor finished, acceptance running or waiting) or verified (accepted); the reason, executor, attempts with reworks, acceptance decisions, chain budget and recent events. Only your own tasks and your chain are readable.",
    inputSchema: { taskId: z.string().min(1).max(80), grantToken }, annotations: readOnly
  }, async input => run(async (ops, identity) => {
    const task = ops.tasks.requireReadable(input.taskId, granted(ops, identity, input.grantToken));
    const history = await ops.tasks.eventHistory(task.id);
    return { id: task.id, title: task.title, state: task.state, reason: task.reason, executor: task.executor ?? null, priority: task.priority, chain: task.chain,
      attempts: task.attempts.map(attempt => ({ n: attempt.n, executor: attempt.executor, outcome: attempt.outcome ?? "running", failureClass: attempt.failureClass, changedFiles: attempt.changedFiles?.length ?? 0, startedAt: attempt.startedAt, endedAt: attempt.endedAt })),
      taskBudget: ops.tasks.budgetUsage(task), chainBudget: ops.tasks.chainBudget(task.chain.rootTaskId), lastDecision: task.reviews?.at(-1), nextStep: task.nextStep, nextAttemptAt: task.nextAttemptAt, ...history, events: history.events.slice(-12) };
  })());

  server.registerTool("agent_delegate_result", {
    description: "Result of a delegated task: executor summary, changed files, outcomes of SnarkRoute's own checks, acceptance decisions (accepted by checks, by the reviewer or by the owner; reworks with unmet criteria), branch (worktree), actual executor and model, cost tier. accepted=true only after acceptance.",
    inputSchema: { taskId: z.string().min(1).max(80) }, annotations: readOnly
  }, async input => run(async (ops, identity) => {
    const task = ops.tasks.requireReadable(input.taskId, identity);
    return { id: task.id, state: task.state, reason: task.reason, verified: task.state === "verified", result: task.result ?? null, contract: task.contract, decisions: task.reviews, evidence: task.evidence };
  })());

  server.registerTool("agent_delegate_cancel", {
    description: "Cancel your own task (or a sub-task in your chain; any task under the owner's power of attorney tasks.control_any, D-24). Stops only the executor process SnarkRoute started for it; never other processes.",
    inputSchema: { taskId: z.string().min(1).max(80), grantToken }, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
  }, async input => run(async (ops, identity) => { const task = await ops.tasks.cancel(input.taskId, granted(ops, identity, input.grantToken)); return { id: task.id, state: task.state, reason: task.reason }; })());

  server.registerTool("agent_delegate_list", {
    description: "Your delegated tasks (or all, for the owner and under the owner's power of attorney over tasks, D-24) with state and reason.",
    inputSchema: { states: z.array(z.string()).max(11).optional(), limit: z.number().int().min(1).max(200).optional(), grantToken }, annotations: readOnly
  }, async input => run(async (ops, caller) => { const identity = granted(ops, caller, input.grantToken); return { tasks: ops.tasks.list({ agentId: identity.kind === "owner" || identity.grant?.scopes.some(scope => scope.startsWith("tasks.")) ? undefined : identity.id, states: input.states as TaskState[] | undefined, limit: input.limit ?? 30 })
    .map(task => ({ id: task.id, title: task.title, state: task.state, reason: task.reason, executor: task.executor ?? null, updatedAt: task.updatedAt })) }; })());

  server.registerTool("agent_delegate_resolve", {
    description: "Decide a blocked or unknown_outcome task after looking at its files: continue (another executor resumes from the current state), requeue, or mark_failed. mark_verified is owner-only.",
    inputSchema: { taskId: z.string().min(1).max(80), action: z.enum(["continue", "requeue", "mark_failed", "mark_verified"]), note: z.string().max(1000).optional(), grantToken },
    annotations: { readOnlyHint: false, openWorldHint: false }
  }, async input => run(async (ops, identity) => { const task = await ops.tasks.resolve(input.taskId, granted(ops, identity, input.grantToken), input.action, input.note); return { id: task.id, state: task.state, reason: task.reason }; })());

  server.registerTool("agent_delegate_verify", {
    description: "Run the independent Acceptor: criterion evidence, code checks and model review when needed. A rejection enqueues continuation, while missing reviewer resources preserve awaiting_verification.",
    inputSchema: { taskId: z.string().min(1).max(80) }, annotations: { readOnlyHint: false, openWorldHint: false }
  }, async input => run(async (ops, identity) => { const task = await ops.tasks.verify(input.taskId, identity); return { id: task.id, state: task.state, reason: task.reason, checks: task.result?.checks ?? [] }; })());

  server.registerTool("agent_acceptor_status", {
    description: "Read the durable acceptance contract, every criterion, independent evidence with timestamps and attempt ids, structured decisions, next step, effects journal, reviewer runs and budgets. Executor session completion never means task acceptance.",
    inputSchema: { taskId: z.string().min(1).max(80) }, annotations: readOnly
  }, async input => run(async (ops, identity) => { const task = ops.tasks.requireReadable(input.taskId, identity); return { id: task.id, state: task.state, reason: task.reason, contract: task.contract, evidence: task.evidence, decisions: task.reviews, reviewerRuns: task.reviewRuns, effects: task.effects, foreman: task.foreman, nextStep: task.nextStep, nextAttemptAt: task.nextAttemptAt, attempts: task.attempts.length, budget: ops.tasks.chainBudget(task.chain.rootTaskId) }; })());

  server.registerTool("agent_schedules", {
    description: "The Workshop's one clock (stage E1): recurring agent jobs with cadence, class (heavy jobs wait while the owner needs the computer), last run, result and next due time; plus every schedule that still runs elsewhere (other apps, ChatGPT automations, housekeeping), with where it lives and any planned move. Do not create your own timer or a local copy of an external schedule: register a job here or ask for one.",
    inputSchema: {}, annotations: readOnly
  }, async () => run(async ops => ops.scheduler.list())());

  server.registerTool("workshop_knowledge_search", {
    description: "Search the Workshop's shared knowledge (stage F) before designing, saying something is impossible or creating a new subsystem: the passport, the owner's decision registry and docs/ by section (path, heading, line), plus lessons/facts/how-tos other agents recorded with their source. Decisions outrank notes; notes are hints to verify, never owner decisions.",
    inputSchema: { query: z.string().min(2).max(500), limit: z.number().int().min(1).max(30).optional(), kinds: z.array(z.enum(["document", "note"])).max(2).optional() }, annotations: readOnly
  }, async input => run(async ops => ops.knowledge.search(input.query, input))());

  server.registerTool("workshop_knowledge_read", {
    description: "Read a docs/ document of the Workshop knowledge base, whole or one section by heading.",
    inputSchema: { path: z.string().min(1).max(300).describe("e.g. docs/goldfish-review.md"), heading: z.string().max(200).optional() }, annotations: readOnly
  }, async input => run(async ops => ops.knowledge.read(input.path, input.heading))());

  server.registerTool("workshop_knowledge_note", {
    description: "Record what the next agent should know: lesson (what failed and what worked), fact (with evidence: path, t-ID, URL or check), howto. Not for owner decisions (decision registry), skills (they are functions, D-06) or facts about the owner (PersonaCore, D-05). supersedes replaces your earlier note.",
    inputSchema: { kind: z.enum(["lesson", "fact", "howto"]), title: z.string().min(1).max(200), text: z.string().min(1).max(8000), tags: z.array(z.string().max(40)).max(10).optional(), taskId: z.string().max(80).optional(), evidence: z.array(z.string().max(300)).max(10).optional(), supersedes: z.string().max(40).optional() },
    annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true }
  }, async input => run(async (ops, identity) => ops.knowledge.note(identity, input))());

  server.registerTool("agent_money_status", {
    description: "The Workshop's one money envelope (R-04, stage E4): the owner's limit for the period in rubles (his answer to the «Решения» sheet, row 41 — the same limit Tove spends from), spent here and by Tove, reserved, remaining, your reservations and the money rules it unifies. An unreadable or ambiguous decision closes spending (limit 0); note says why.",
    inputSchema: {}, annotations: readOnly
  }, async () => run(async (ops, identity) => ops.money.status(identity))());

  server.registerTool("agent_money_reserve", {
    description: "Reserve an amount BEFORE any spend (a purchase, a paid response, a paid model). granted:true means the envelope covers it — you do not ask the owner for each spend. Above the limit you get ownerReason needs_money: report it, do not spend. The same key returns the same reservation. A reservation never bypasses SnarkBridge's payment protection.",
    inputSchema: { key: z.string().min(1).max(200), amount: z.number().positive().max(10_000_000).describe("Rubles"), purpose: z.string().min(1).max(500), taskId: z.string().max(80).optional() },
    annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true }
  }, async input => run(async (ops, identity) => ops.money.reserve(identity, input))());

  server.registerTool("agent_money_settle", {
    description: "Settle a reservation after the spend: outcome spent with the actual amount, or released if nothing was spent. Settle an uncertain outcome only after you verified it.",
    inputSchema: { id: z.string().min(1).max(80), outcome: z.enum(["spent", "released"]), actual: z.number().min(0).max(10_000_000).optional(), note: z.string().max(500).optional() },
    annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true }
  }, async input => run(async (ops, identity) => ops.money.settle(identity, input))());

  server.registerTool("agent_goldfish_reviews", {
    description: "Goldfish (Elephant-Goldfish Model) review results: without taskId, the latest reviews of tasks you can read (target, converged, rounds, open findings, model families, escalations for the owner); with taskId, every round, reviewer, finding, settled contest and the markdown report.",
    inputSchema: { taskId: z.string().max(80).optional(), limit: z.number().int().min(1).max(100).optional() }, annotations: readOnly
  }, async input => run(async (ops, identity) => {
    if (input.taskId) { const task = ops.tasks.requireReadable(input.taskId, identity); const { readFile } = await import("node:fs/promises");
      return { taskId: task.id, state: task.state, reviews: await Promise.all(Object.values(task.goldfish ?? {}).map(async state => ({ ...state, report: state.reportPath ? (await readFile(state.reportPath, "utf8").catch(() => "")).slice(0, 30000) : undefined }))) }; }
    const index = await ops.store.readState<Record<string, { taskId: string }>>("goldfish-reviews", {});
    return { reviews: Object.values(index).filter(entry => { try { ops.tasks.requireReadable(entry.taskId, identity); return true; } catch { return false; } }).slice(0, input.limit ?? 20) };
  })());

  server.registerTool("agent_review_cycle_submit", {
    description: "ONLY for large work (owner decision D-16: an architectural decision, a new subsystem, a change across several modules, or one that is hard to undo). For small and medium tasks use agent_delegate_submit with the project's tests instead; Goldfish review did not converge on a small task in four pilot runs. Starts the development cycle: a goal with two stages in ONE shared workspace — design (you or the routed executor is the Elephant and writes the spec; independent Goldfish reviewers without your history review it until two clean rounds) and implementation against the APPROVED spec, accepted only by the project's tests AND a Goldfish conformance review. No owner gates: findings come back as continuation; escalations are recorded for the owner without stopping.",
    inputSchema: { title: z.string().min(1).max(200), goal: z.string().min(1).max(20000).describe("The task statement (requirements). Reviewers of the requirements lens see it; they never see your discussion."),
      workspace: z.string().min(1).max(1000).describe("Absolute shared workspace (your worktree) inside your allowed roots."), spec: z.string().max(300).optional().describe("Spec path; default docs/designs/<slug>.md"),
      context: z.array(z.string().min(1).max(300)).max(40).optional().describe("Existing source files and docs the design reviewers must read."),
      tests: z.array(z.object({ type: z.literal("command"), command: z.string().min(1).max(200), args: z.array(z.string().max(2000)).max(40).optional(), timeoutMs: z.number().int().min(1000).max(900_000).optional() })).min(1).max(10),
      designLenses: z.array(z.enum(["requirements", "design_critic", "zoom_out", "comprehension", "implementation_readiness"])).min(1).max(6).optional(),
      executor: z.string().max(80).optional(), priority: z.number().int().min(0).max(100).optional(), minFamilies: z.number().int().min(1).max(4).optional(), goalId: z.string().max(40).optional(), idempotencyKey: z.string().max(200).optional() },
    annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true }
  }, async input => run(async (ops, identity) => { const { submitReviewCycle } = await import("../agent-ops/goldfish"); return submitReviewCycle({ tasks: ops.tasks, goals: ops.goals }, identity, input as Parameters<typeof submitReviewCycle>[2]); })());

  server.registerTool("agent_acceptor_inspect", {
    description: "Submit an existing result for independent acceptance without first running an executor. The contract, permissions, evidence and budgets are persisted; a failed result may enqueue authorized continuation. Claims in inputs are never proof. Use for results produced outside the delegation queue.",
    inputSchema: taskSpecShape, annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true }
  }, async input => run(async (ops, identity) => { const { task, deduplicated } = await ops.tasks.submit(identity, input as TaskSpec, { inspectExisting: true }); return { taskId: task.id, deduplicated, state: task.state, reason: task.reason }; })());

  for (const action of ["pause", "resume"] as const) server.registerTool(`agent_delegate_${action}`, {
    description: action === "pause" ? "Pause your task at the next stage boundary. Persists across restarts and prevents further executor/reviewer stages." : "Resume a paused task from saved state; this does not authorize repeating uncertain external actions.",
    inputSchema: { taskId: z.string().min(1).max(80), grantToken }, annotations: { readOnlyHint: false, openWorldHint: false }
  }, async input => run(async (ops, identity) => { const task = await ops.tasks[action](input.taskId, granted(ops, identity, input.grantToken)); return { id: task.id, state: task.state, reason: task.reason }; })());

  server.registerTool("agent_task_effect", {
    description: "Reserve a declared external action BEFORE acting (begin). Execute only if execute=true; duplicate/uncertain receipts return false. reconcile independently reads the contract's check. not_performed requires owner evidence and note before authorizing any retry.",
    inputSchema: { taskId: z.string().min(1).max(80), key: z.string().min(1).max(80), action: z.enum(["begin", "reconcile", "not_performed"]), note: z.string().max(2000).optional() }, annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true }
  }, async input => run(async (ops, identity) => ops.tasks.effect(input.taskId, identity, input.key, input.action, input.note))());

  server.registerTool("agent_task_amend", {
    description: "The submitting principal may clarify requirements between stages with an audit note. The executor and reviewer cannot weaken their contract, and scope/permissions cannot expand.",
    inputSchema: { taskId: z.string().min(1).max(80), note: z.string().min(1).max(2000), goal: z.string().min(1).max(40000).optional(), expectedResult: z.string().max(4000).optional(), criteria: z.array(criterion).min(1).max(30).optional(), checks: z.array(check).max(30).optional() }, annotations: { readOnlyHint: false, openWorldHint: false }
  }, async input => run(async (ops, identity) => { const { taskId, note, ...patch } = input; const task = await ops.tasks.amend(taskId, identity, patch as Partial<TaskSpec>, note); return { id: task.id, contract: task.contract }; })());

  server.registerTool("agent_resource_acquire", {
    description: "Atomically reserve GPU/VRAM, RAM, CPU or heavy disk for your own heavy work outside delegation (a script, a render, a model load). Respects the computer mode and the owner's reserve; returns a lease id or why to wait. Release it with agent_resource_release as soon as you finish; heartbeat long work.",
    inputSchema: { class: z.enum(["heavy", "light"]), purpose: z.string().min(1).max(200), vramMiB: z.number().int().min(0).max(200_000).optional(), ramMiB: z.number().int().min(0).max(1_000_000).optional(),
      cpuSlots: z.number().int().min(1).max(64).optional(), diskHeavy: z.boolean().optional(), runtimeId: z.string().max(80).optional(), ttlMinutes: z.number().int().min(1).max(120).optional() },
    annotations: { readOnlyHint: false, openWorldHint: false }
  }, async input => run(async (ops, identity) => {
    const decision = await ops.acquireAgentLease(identity, { class: input.class, purpose: input.purpose, vramMiB: input.vramMiB, ramMiB: input.ramMiB, cpuSlots: input.cpuSlots, diskHeavy: input.diskHeavy, runtimeId: input.runtimeId, ttlMs: input.ttlMinutes ? input.ttlMinutes * 60_000 : undefined });
    return decision.granted ? { granted: true, leaseId: decision.lease.id, vramMiB: decision.lease.vramMiB, estimateSource: decision.lease.estimateSource, ttlMs: decision.lease.ttlMs } : decision;
  })());

  server.registerTool("agent_resource_heartbeat", {
    description: "Keep your resource lease alive during long work.", inputSchema: { leaseId: z.string().min(1).max(80) }, annotations: { readOnlyHint: false, openWorldHint: false }
  }, async input => run(async (ops, identity) => {
    const lease = ops.dispatcher.get(input.leaseId);
    if (lease && lease.agentId !== identity.id) throw new AgentOpsError("NOT_YOUR_LEASE", "Чужой резерв.");
    return { ok: ops.dispatcher.heartbeat(input.leaseId) };
  })());

  server.registerTool("agent_resource_release", {
    description: "Release your resource lease.", inputSchema: { leaseId: z.string().min(1).max(80) }, annotations: { readOnlyHint: false, openWorldHint: false }
  }, async input => run(async (ops, identity) => ({ released: ops.releaseAgentLease(identity, input.leaseId) }))());

  server.registerTool("computer_mode_status", {
    description: "The owner's computer mode (Компьютер нужен мне / Можно работать в фоне / Компьютер свободен), its source (manual, schedule in Europe/Moscow, conservative default), limits and reserves, owner applications running, resource load, active leases, locks and queue counts. Agents cannot change the mode.",
    inputSchema: {}, annotations: readOnly
  }, async () => run(async ops => {
    const status = await ops.status();
    return { mode: status.mode, manual: status.manual, schedule: status.schedule, ownerApps: status.ownerApps, resources: status.resources, leases: status.leases.map(lease => ({ id: lease.id, purpose: lease.purpose, class: lease.class, vramMiB: lease.vramMiB, agentId: lease.agentId, state: lease.state })),
      locks: status.locks.map(lock => ({ key: lock.key, task: lock.ownerTaskId, state: lock.state })), queue: status.queue };
  })());

  // Kept for clients that learned the Phase 1 name; now backed by the live catalog.
  server.registerTool("coding_agents_discover", {
    description: "Local coding executors (Codex CLI, Claude Code, local route) with install/login status, quota ledger (unknown unless a provider reported it) and availability. Same data as agent_capabilities kind=executor; delegate with agent_delegate_submit.",
    inputSchema: {}, annotations: readOnly
  }, async () => run(async (ops, identity) => {
    await ops.tasks.refreshExecutorProbes(false);
    return { schema_version: 2, executors: (await ops.catalog.list(identity, { kind: "executor" })).map(entry => ({ id: entry.id.slice("executor:".length), title: entry.title, discovered: entry.status.discovered,
      available: entry.status.available, verified: entry.status.verified, checkedAt: entry.status.checkedAt, detail: entry.status.detail, summary: entry.summary })), delegation: { status: "implemented", submit: "agent_delegate_submit" } };
  })());
}

export async function workshopPreflight(ops: AgentOps, identity: AgentIdentity, input: TaskSpec & { mode: "preview" | "execute" }): Promise<unknown> {
  const { mode, ...rawSpec } = input;
  const spec = normalizeSpec(rawSpec as TaskSpec);
  try {
    const [capabilities, knowledge, passport, decisions] = await Promise.all([
      // CapabilityCatalog.query is an exact substring filter. A free-form task
      // is not a catalog identifier, so passing the whole goal would normally
      // hide every capability and make the "discovery" result misleading.
      ops.catalog.list(identity),
      ops.knowledge.search(spec.goal.slice(0, 500), { limit: 10 }),
      ops.knowledge.read("docs/WORKSHOP-PASSPORT.md"),
      ops.knowledge.read("docs/decisions/REGISTRY.md")
    ]);
    await ops.tasks.refreshExecutorProbes(false);
    const candidates = rankExecutors({ spec, policy: identity.policy, adapters: ops.adapters, probes: ops.tasks.probeSnapshot() })
      .map(candidate => ({ ...candidate, availability: ops.ledger.availability(candidate.executorId, candidate.tier) }));
    const preflight = {
      status: "PREFLIGHT_OK",
      passportVersion: readPassportVersion(),
      sources: ["agent_capabilities", "workshop_knowledge", "docs/WORKSHOP-PASSPORT.md", "docs/decisions/REGISTRY.md", "agent_router"],
      capabilities: capabilities.slice(0, 10), knowledge, passport: Boolean(passport), decisions: Boolean(decisions), candidates
    };
    if (mode === "preview") return { ...preflight, mode, submitted: false };
    const { task, deduplicated } = await ops.tasks.submit(identity, rawSpec as TaskSpec);
    return { ...preflight, mode, submitted: true, taskId: task.id, deduplicated, state: task.state, reason: task.reason };
  } catch (error) {
    return { status: "PREFLIGHT_UNAVAILABLE", mode, submitted: false, error: errorMessage(error) };
  }
}

function text(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}
