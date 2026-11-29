import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AgentOps } from "../agent-ops";
import type { AgentIdentity } from "../agent-ops/types";
import { z } from "zod";

type Handler = (fn: (ops: AgentOps, identity: AgentIdentity, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
  (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
type OwnerOnly = (identity: AgentIdentity, what: string) => void;
type Runner = (args: string[]) => Promise<unknown>;
const exec = promisify(execFile);
const home = process.env.WHITE_RABBIT_HOME || "Y:\\Приложения\\Белый Кролик";
const idsSchema = z.object({ ids: z.array(z.string().regex(/^[a-f0-9]{16}$/)).min(1).max(100) }).strict();
async function run(args: string[]): Promise<unknown> {
  const { stdout } = await exec("python", [join(home, "rabbit.py"), ...args], {
    cwd: home, windowsHide: true, timeout: 90_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8"
  });
  return JSON.parse(stdout);
}
export function registerWhiteRabbitRoutes(app: FastifyInstance, handle: Handler, ownerOnly: OwnerOnly, runner: Runner = run) {
  // One writer/reader at a time. Only the owner may cause imports or prepare packages.
  let tail: Promise<unknown> = Promise.resolve();
  const serial = (args: string[]) => {
    const next = tail.then(() => runner(args));
    tail = next.catch(() => undefined);
    return next;
  };
  app.get("/api/agent-ops/white-rabbit", handle(async (_ops, identity) => {
    ownerOnly(identity, "Белый Кролик");
    return serial(["--list"]);
  }));
  app.post("/api/agent-ops/white-rabbit/prepare", handle(async (_ops, identity, request, reply) => {
    ownerOnly(identity, "Белый Кролик");
    const parsed = idsSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "Выбери от 1 до 100 корректных опенколлов." });
    const folders = await serial(["--prepare", ...new Set(parsed.data.ids)]);
    return { ok: true, folders };
  }));
}
