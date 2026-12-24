import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AgentOps } from "../agent-ops";
import { JUDGE_EXECUTORS } from "../agent-ops/acceptance-judge";
import { AgentOpsError } from "../agent-ops/tasks";
import type { AgentIdentity } from "../agent-ops/types";

type Handler = (fn: (ops: AgentOps, identity: AgentIdentity, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
const pick = z.object({ executor: z.enum(JUDGE_EXECUTORS), model: z.string().regex(/^[A-Za-z0-9._[\]-]{1,80}$/), effort: z.string().regex(/^[a-z]{2,16}$/).optional() }).strict().nullable();
const schema = z.object({ main: pick, reserve: pick, whenBusy: z.enum(["auto", "wait"]) }).strict();

/** D-32: who judges finished work. Only the owner reads the live lists and changes the choice. */
export function registerAcceptanceJudgeRoutes(app: FastifyInstance, handle: Handler): void {
  const owner = (identity: AgentIdentity) => { if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Судью выбирает только владелец.", {}, 403); };
  app.get("/api/agent-ops/acceptance-judge", handle(async (ops, identity, _request, reply) => {
    owner(identity); reply.header("Cache-Control", "no-store");
    const [settings, options] = await Promise.all([ops.judge.settings(), ops.judge.options()]);
    return { ok: true, settings, options };
  }));
  // D-36: the owner's switch for moving checked results by the system itself.
  app.put("/api/agent-ops/auto-integration", { bodyLimit: 256 }, handle(async (ops, identity, request, reply) => {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Автоперенос включает и выключает только владелец.", {}, 403);
    const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(request.body);
    if (!parsed.success) throw new AgentOpsError("BAD_REQUEST", "Нужно enabled: true или false.", {}, 400);
    reply.header("Cache-Control", "no-store"); return { ok: true, autoIntegration: await ops.autoIntegration.set(parsed.data.enabled) };
  }));
  app.put("/api/agent-ops/acceptance-judge", { bodyLimit: 4096 }, handle(async (ops, identity, request, reply) => {
    owner(identity);
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) throw new AgentOpsError("BAD_REQUEST", "Нужны основной судья, запасной и что делать, если они заняты.", {}, 400);
    const settings = await ops.judge.set(parsed.data).catch(error => { throw new AgentOpsError("BAD_REQUEST", String(error instanceof Error ? error.message : error), {}, 400); });
    reply.header("Cache-Control", "no-store"); return { ok: true, settings };
  }));
}
