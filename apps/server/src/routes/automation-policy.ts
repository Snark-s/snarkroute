import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AgentOps } from "../agent-ops";
import type { AgentIdentity } from "../agent-ops/types";
import { AgentOpsError } from "../agent-ops/tasks";

type Handler = (fn: (ops: AgentOps, identity: AgentIdentity, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
const percent = z.number().finite().min(0).max(100);
const subscription = z.object({ enabled: z.boolean().optional(), fiveHourPercent: percent.optional(), weeklyPercent: percent.optional() }).strict();
const schema = z.object({ subscriptions: z.object({ codex: subscription.optional(), claude: subscription.optional() }).strict().optional(), localFallbackEnabled: z.boolean().optional(), preferLocalInFreeSchedule: z.boolean().optional(), cloudExecutorsEnabled: z.boolean().optional() }).strict().refine(value => value.localFallbackEnabled !== undefined || value.preferLocalInFreeSchedule !== undefined || value.cloudExecutorsEnabled !== undefined || Object.values(value.subscriptions ?? {}).some(v => Object.keys(v ?? {}).length));

export function registerAutomationPolicyRoutes(app: FastifyInstance, handle: Handler): void {
  app.get("/api/agent-ops/usage-status", handle(async (ops, _identity, _request, reply) => {
    reply.header("Cache-Control", "no-store"); return { ok: true, policy: ops.ledger.automationPolicy() };
  }));
  app.get("/api/agent-ops/automation-policy", handle(async (ops, _identity, _request, reply) => {
    reply.header("Cache-Control", "no-store"); return { ok: true, policy: ops.ledger.automationPolicy() };
  }));
  app.put("/api/agent-ops/automation-policy", { bodyLimit: 16_384 }, handle(async (ops, identity, request, reply) => {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Лимиты автоматической работы меняет только владелец.", {}, 403);
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) throw new AgentOpsError("BAD_REQUEST", "Нужны переключатели true/false и независимые лимиты от 0 до 100%.", {}, 400);
    try { await ops.ledger.setAutomationPolicy(parsed.data); }
    catch { throw new AgentOpsError("POLICY_PERSIST_FAILED", "Хранилище не подтвердило сохранение настроек. Предыдущая политика сохранена.", {}, 503); }
    await ops.tasks.automationPolicyChanged();
    reply.header("Cache-Control", "no-store"); return { ok: true, policy: ops.ledger.automationPolicy() };
  }));
}
