import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { agentOpsInstance } from "../agent-ops";
import { OWNER_LIMIT_ROW, parseOwnerLimit } from "../agent-ops/money";
import { AgentOpsError } from "../agent-ops/tasks";
import { pultService, type PultService } from "../pult/service";
import { secretaryInbox } from "../services/secretary-inbox";
import { resolveHttpIdentity } from "./agent-ops";

const ROOT = "/api/workshop/pult";
type Options = { isOwner?: (request: FastifyRequest) => Promise<boolean>; service?: Pick<PultService, "status" | "link" | "enable" | "disable">; amend?: typeof secretaryInbox.amend };

async function ownerRequest(request: FastifyRequest): Promise<boolean> {
  const ops = await agentOpsInstance();
  return Boolean(ops && resolveHttpIdentity(ops, request).kind === "owner");
}

/** D-37: the owner's page of the remote panel. Agents never see the link and never switch it. */
export function registerPultRoutes(app: FastifyInstance, options: Options = {}): void {
  const service = () => options.service ?? pultService();
  const handle = (run: (request: FastifyRequest) => Promise<Record<string, unknown>>) => async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try {
      if (!await (options.isOwner ?? ownerRequest)(request)) return reply.code(401).send({ ok: false, code: "OWNER_ONLY", error: "Нужен вход владельца." });
      return { ok: true, ...await run(request) };
    } catch (error) {
      const status = error instanceof AgentOpsError ? error.status : (error as { statusCode?: number }).statusCode ?? 503;
      return reply.code(status).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
  app.get(ROOT, handle(async () => ({ pult: await service().status() })));
  app.post(ROOT, { bodyLimit: 1024 }, handle(async request => {
    const action = ((request.body ?? {}) as { action?: string }).action;
    if (action === "link") return { link: await service().link() };
    if (action === "enable" || action === "rotate") return { link: await service().enable() };
    if (action === "disable") { await service().disable(); return { pult: await service().status() }; }
    throw new AgentOpsError("BAD_REQUEST", "action: link, enable, rotate или disable.", {}, 400);
  }));
  /** Not a second limit: the owner's new answer goes into the same cell «Решения» №41 that Tove reads. */
  app.put(`${ROOT}/money-limit`, { bodyLimit: 2048 }, handle(async request => {
    const { answer, expected } = (request.body ?? {}) as { answer?: unknown; expected?: unknown };
    if (typeof answer !== "string" || !parseOwnerLimit(answer) || typeof expected !== "string") throw new AgentOpsError("BAD_REQUEST", "Нужны сумма, валюта и период, а также прежний ответ.", {}, 400);
    await (options.amend ?? secretaryInbox.amend)(OWNER_LIMIT_ROW, answer, expected);
    return { answer };
  }));
}
