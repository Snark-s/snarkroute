import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AgentOps } from "../agent-ops";
import type { AgentIdentity } from "../agent-ops/types";
import { z } from "zod";
import { summarizeOpportunities } from "./white-rabbit-summary";
import { readRabbitForm } from "./white-rabbit-form";

type Handler = (fn: (ops: AgentOps, identity: AgentIdentity, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
  (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
type OwnerOnly = (identity: AgentIdentity, what: string) => void;
type Runner = (args: string[]) => Promise<unknown>;
type Call = { id: string; form_url?: string; status?: string };
type Inspector = (call: Call, force?: boolean) => Promise<unknown>;
const exec = promisify(execFile);
const home = process.env.WHITE_RABBIT_HOME || "Y:\\Приложения\\Белый Кролик";
const idSchema = z.string().regex(/^[a-f0-9]{16}$/);
const idsSchema = z.object({ ids: z.array(idSchema).min(1).max(100) }).strict();
async function run(args: string[]): Promise<unknown> {
  const { stdout } = await exec("python", [join(home, "rabbit.py"), ...args], {
    cwd: home, windowsHide: true, timeout: args[0] === "--prepare" ? 360_000 : 90_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8"
  });
  return JSON.parse(stdout);
}
export function registerWhiteRabbitRoutes(app: FastifyInstance, handle: Handler, ownerOnly: OwnerOnly, runner: Runner = run,
  inspector: Inspector = (call, force) => readRabbitForm(home, call, undefined, force)) {
  // Serialize local registry operations; no separate scheduler or shared task queue.
  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = tail.then(fn);
    tail = next.catch(() => undefined);
    return next;
  }
  async function calls(): Promise<Call[]> {
    const snapshot = await runner(["--list"]) as { items?: Call[] };
    return Array.isArray(snapshot.items) ? snapshot.items : [];
  }
  app.get("/api/agent-ops/white-rabbit", handle(async (_ops, identity) => {
    ownerOnly(identity, "Белый Кролик");
    return serial(() => runner(["--list"]));
  }));
  app.post("/api/agent-ops/white-rabbit/summaries", handle(async (_ops, identity) => {
    ownerOnly(identity, "Белый Кролик");
    return serial(async () => ({ summaries: await summarizeOpportunities(app, home, await calls()) }));
  }));
  app.post("/api/agent-ops/white-rabbit/inspect-form", handle(async (_ops, identity, request, reply) => {
    ownerOnly(identity, "Белый Кролик");
    const parsed = z.object({ id: idSchema }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "Некорректный ID." });
    return serial(async () => {
      const item = (await calls()).find(i => i.id === parsed.data.id);
      if (!item?.form_url) return reply.code(404).send({ ok: false, error: "У этого опенколла нет ссылки на форму." });
      const form = await inspector(item, true);
      return form ? { ok: true, form } : reply.code(400).send({ ok: false, error: "Недопустимый адрес формы." });
    });
  }));
  // Owner: "we do not take part" — status skipped; the item leaves the feed and stays hidden after re-import.
  app.post("/api/agent-ops/white-rabbit/skip", handle(async (_ops, identity, request, reply) => {
    ownerOnly(identity, "Белый Кролик");
    const parsed = idsSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "Выбери от 1 до 100 корректных опенколлов." });
    const ids = [...new Set(parsed.data.ids)];
    return serial(async () => {
      const result = await runner(["--skip", ...ids]);
      return { ok: true, skipped: Array.isArray(result) ? result.filter((x): x is string => typeof x === "string") : [] };
    });
  }));
  app.post("/api/agent-ops/white-rabbit/prepare", handle(async (_ops, identity, request, reply) => {
    ownerOnly(identity, "Белый Кролик");
    const parsed = idsSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "Выбери от 1 до 100 корректных опенколлов." });
    const ids = [...new Set(parsed.data.ids)];
    // Browser inspection and model generation are sequential per opportunity. No form submissions.
    return serial(async () => {
      const selected = await calls();
      const folders: string[] = [];
      for (const id of ids) {
        const call = selected.find(i => i.id === id);
        if (!call || ["submitted","accepted","rejected","skipped","ready"].includes(call.status || "")) continue;
        if (call.form_url) await inspector(call);
        const result = await runner(["--prepare", id]);
        if (Array.isArray(result)) folders.push(...result.filter((x): x is string => typeof x === "string"));
      }
      return { ok: true, folders };
    });
  }));
}
