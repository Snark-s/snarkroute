import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AgentOps } from "../agent-ops";
import type { AgentIdentity } from "../agent-ops/types";
import { foremanRegistry } from "../agent-ops/foreman";
import { AgentOpsError, buildTaskPrompt } from "../agent-ops/tasks";

export function registerForemanRoutes(app: FastifyInstance, ready: Promise<AgentOps>, identityOf: (ops: AgentOps, request: FastifyRequest) => AgentIdentity): void {
  const wrap = (handler: (ops: AgentOps, identity: AgentIdentity, request: FastifyRequest) => unknown) => async (request: FastifyRequest, reply: any) => {
    try {
      const ops = await ready, identity = identityOf(ops, request);
      if (identity.kind === "anonymous") throw new AgentOpsError("IDENTITY_REQUIRED", "Foreman требует существующие полномочия агента или сессию владельца.", {}, 401);
      return await handler(ops, identity, request);
    } catch (error) { return reply.code(error instanceof AgentOpsError ? error.status : 500).send({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
  };
  app.get("/api/agent-ops/foreman", wrap((ops, identity) => foremanRegistry(ops.tasks.list({ limit: 10000 }).filter(task => ops.tasks.canRead(task, identity)))));
  app.get("/api/agent-ops/tasks/:id/context", wrap((ops, identity, request) => {
    const task = ops.tasks.requireReadable((request.params as { id: string }).id, identity);
    return { ok: true, taskId: task.id, state: task.state, contract: task.contract, nextStep: task.nextStep, foreman: task.foreman, prompt: buildTaskPrompt(task) };
  }));
  app.post("/api/agent-ops/foreman/action", wrap(async (ops, identity, request) => {
    await ops.tasks.foremanAction(identity, request.body as Parameters<typeof ops.tasks.foremanAction>[1]);
    return { ok: true };
  }));
}
