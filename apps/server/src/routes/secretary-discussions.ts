import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AgentOps } from "../agent-ops";
import { AgentOpsError } from "../agent-ops/tasks";
import type { AgentIdentity } from "../agent-ops/types";

type Handler = (fn: (ops: AgentOps, identity: AgentIdentity, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
const root = "/api/agent-ops/secretary/discussions/:key";
const postSchema = z.object({ text: z.string().trim().min(1).max(10_000), requestKey: z.string().trim().min(1).max(200), kind: z.enum(["message", "autonomy"]).optional(), askAgent: z.boolean().optional() }).strict();
const decisionSchema = z.object({ answer: z.string().trim().min(1).max(10_000), expectedQuestion: z.string().min(1).max(20_000) }).strict();
const partSchema = z.object({ answer: z.string().trim().min(1).max(4000) }).strict();
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new AgentOpsError("BAD_REQUEST", "Некорректные поля запроса обсуждения.", {}, 400);
  return result.data;
}
export function registerSecretaryDiscussionRoutes(app: FastifyInstance, handle: Handler): void {
  app.get("/api/agent-ops/secretary/discussions", handle(async (ops, identity, request, reply) => {
    if (identity.kind !== "owner" && identity.policy.level < 3) throw new AgentOpsError("OWNER_ONLY", "История доступна владельцу и доверенным агентам.", {}, 403);
    const { q } = parse(z.object({ q: z.string().max(200).optional() }), request.query);
    reply.header("Cache-Control", "no-store"); return { ok: true, discussions: ops.secretary.discussions.list(q) };
  }));
  app.get(root, handle(async (ops, identity, request, reply) => {
    if (identity.kind !== "owner" && identity.policy.level < 3) throw new AgentOpsError("OWNER_ONLY", "История доступна владельцу и доверенным агентам.", {}, 403);
    reply.header("Cache-Control", "no-store");
    return { ok: true, discussion: await ops.secretary.discussions.get((request.params as { key: string }).key) };
  }));
  app.post(`${root}/messages`, { bodyLimit: 131_072 }, handle(async (ops, identity, request, reply) => {
    reply.header("Cache-Control", "no-store");
    return reply.code(202).send({ ok: true, discussion: await ops.secretary.discussions.post((request.params as { key: string }).key, identity, parse(postSchema, request.body)) });
  }));
  app.post(`${root}/decision`, { bodyLimit: 131_072 }, handle(async (ops, identity, request, reply) => {
    reply.header("Cache-Control", "no-store");
    return { ok: true, discussion: await ops.secretary.discussions.decide((request.params as { key: string }).key, identity, parse(decisionSchema, request.body)) };
  }));
  app.post(`${root}/parts/:partId`, { bodyLimit: 32_768 }, handle(async (ops, identity, request) => {
    const { key, partId } = request.params as { key: string; partId: string };
    return { ok: true, discussion: await ops.secretary.discussions.savePart(key, identity, partId, parse(partSchema, request.body).answer) };
  }));
}
