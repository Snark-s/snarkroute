import type { FastifyInstance } from "fastify";
import type { AgentOps } from "../agent-ops";
import { AgentOpsError } from "../agent-ops/tasks";
import { resolveHttpIdentity } from "./agent-ops";
import { buzhaMemory } from "../buzha/memory";
import { buzhaModels } from "./buzha-model-gateway";
import { buzhaPrepared } from "../buzha/prepared";
import { BRIDGE_CLIENT_ID, createOutreachBridge, OutreachBridgeRefused, type OutreachBridge } from "../buzha/outreach-bridge";
import type { AgentIdentity } from "../agent-ops/types";
import { registerChatgptShiftRoutes } from "./chatgpt-shift";

const bridges = new WeakMap<object, OutreachBridge>();
/** One mailing bridge per running agent-ops: the HTTP routes and the Workshop clock share its state and lock. */
export function outreachBridgeOf(ops: AgentOps): OutreachBridge {
  let bridge = bridges.get(ops);
  if (!bridge) {
    bridge = createOutreachBridge({
      tasks: () => ops.tasks.list({ agentId: "app:buzha", limit: 300 }),
      cancel: (id, reason) => ops.tasks.cancel(id, ops.registry.owner("partner outreach: day taken by ChatGPT"), reason),
      notify: (subject, body) => ops.mail.send(ops.registry.app("secretary", "Секретарь"), { to: "owner", subject, body })
    });
    bridges.set(ops, bridge);
  }
  return bridge;
}

/** Only the SnarkBridge client «chatgpt» (and the owner, for checks) writes the mailing through the bridge. */
function bridgeWriter(identity: AgentIdentity): string {
  if (identity.id === BRIDGE_CLIENT_ID || identity.kind === "owner") return identity.id === BRIDGE_CLIENT_ID ? BRIDGE_CLIENT_ID : "owner";
  throw new AgentOpsError("BRIDGE_ONLY", "Рассылку через мост пишет только ChatGPT, подключённый к SnarkBridge.", {}, 403);
}
async function bridged<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); }
  catch (error) {
    if (error instanceof OutreachBridgeRefused) throw new AgentOpsError(error.code.toUpperCase(), error.message, {}, error.status);
    const message = String(error instanceof Error ? error.message : error);
    if (message.startsWith("OUTREACH_REFUSED")) throw new AgentOpsError("OUTREACH_REFUSED", message, {}, 409);
    throw error;
  }
}

export function registerBuzhaAgentRoutes(app: FastifyInstance, ready: Promise<AgentOps>) {
  const handle = (fn: (ops: AgentOps, request: any) => Promise<unknown>) => async (request: any, reply: any) => {
    try { return { ok: true, ...await fn(await ready, request) as object }; }
    catch (error) { return reply.code(error instanceof AgentOpsError ? error.status : 503).send({ ok: false, code: error instanceof AgentOpsError ? error.code : "BUZHA_UNAVAILABLE", error: String(error instanceof Error ? error.message : error) }); }
  };
  app.get("/api/agents/buzha", handle(async (ops, request) => ops.buzha.status(resolveHttpIdentity(ops, request))));
  app.get("/api/agents/buzha/prepared", handle(async () => ({ prepared: await buzhaPrepared() })));
  app.post("/api/agents/buzha/messages", handle(async (ops, request) => ops.buzha.submit(resolveHttpIdentity(ops, request), request.body)));
  app.post("/api/agents/buzha/communications/poll", handle(async (ops, request) => ops.buzha.pollCommunications(resolveHttpIdentity(ops, request))));
  app.post("/api/agents/buzha/schedules/trigger",handle(async(ops,request)=>ops.buzha.scheduleTrigger(resolveHttpIdentity(ops,request),request.body)));
  app.post("/api/agents/buzha/schedules/handoff",handle(async(ops,request)=>ops.buzha.acknowledgeScheduleSource(resolveHttpIdentity(ops,request),request.body)));
  app.post("/api/agents/buzha/model", handle(async (ops, request) => {
    const identity = resolveHttpIdentity(ops, request); if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Настройку основной модели меняет владелец.", {}, 403);
    const model = request.body?.model;
    if (typeof model !== "string" || model && !(await buzhaModels()).some(entry => entry.id === model && ["local_openai", "chatgpt_subscription", "claude_subscription"].includes(entry.provider))) throw new AgentOpsError("BAD_REQUEST", "Нужна доступная локальная модель или разрешённая подписка.");
    await buzhaMemory("/api/model", { model }); await ops.tasks.refreshExecutorProbes(true); return { configuredModel: model || "auto" };
  }));
  app.get("/api/agents/buzha/tasks/:id", handle(async (ops, request) => {
    const task = ops.buzha.task(request.params.id, resolveHttpIdentity(ops, request));
    return { task: ops.buzha.view(task), ...await ops.tasks.eventHistory(task.id) };
  }));
  app.get("/api/agents/buzha/tasks/:id/status", handle(async (ops, request) => ops.buzha.observeTask(request.params.id, resolveHttpIdentity(ops, request))));
  app.get("/api/agents/buzha/tasks/:id/conversation",handle(async(ops,request)=>ops.buzha.conversation(request.params.id,resolveHttpIdentity(ops,request))));
  // ChatGPT's hourly shift for the shared queue rides on the same SnarkBridge identity (owner, 29.11.2026).
  registerChatgptShiftRoutes(app, ready);
  // The partner mailing written by ChatGPT through SnarkBridge (owner, 29.11.2026).
  const outreach = "/api/agents/buzha/outreach/bridge";
  app.post(`${outreach}/claim`, handle(async (ops, request) => bridged(() => outreachBridgeOf(ops).claim(bridgeWriter(resolveHttpIdentity(ops, request))))));
  app.get(`${outreach}/status`, handle(async (ops, request) => bridged(async () => ({ status: await outreachBridgeOf(ops).status(bridgeWriter(resolveHttpIdentity(ops, request))) }))));
  app.post(`${outreach}/history`, handle(async (ops, request) => bridged(async () => ({ history: await outreachBridgeOf(ops).history(bridgeWriter(resolveHttpIdentity(ops, request)), request.body?.query) }))));
  app.post(`${outreach}/send`, handle(async (ops, request) => bridged(async () => ({ letter: await outreachBridgeOf(ops).send(bridgeWriter(resolveHttpIdentity(ops, request)), request.body ?? {}) }))));
  // 25.12.2026: a reply to a partner's answer is only a draft in the owner's Gmail; he sends it himself.
  app.post(`${outreach}/reply-draft`, handle(async (ops, request) => bridged(async () => ({ draft: await outreachBridgeOf(ops).replyDraft(bridgeWriter(resolveHttpIdentity(ops, request)), request.body ?? {}) }))));
  app.post(`${outreach}/report`, handle(async (ops, request) => bridged(() => outreachBridgeOf(ops).report(bridgeWriter(resolveHttpIdentity(ops, request)), request.body?.report))));
  for (const action of ["pause", "resume", "cancel", "continue"] as const) app.post(`/api/agents/buzha/tasks/:id/${action}`, handle(async (ops, request) => ({ task: await ops.buzha.control(request.params.id, resolveHttpIdentity(ops, request), action) })));
}
