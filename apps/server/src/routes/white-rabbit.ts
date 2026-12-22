import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AgentOps } from "../agent-ops";
import type { AgentIdentity } from "../agent-ops/types";
import { z } from "zod";
import { summarizeOpportunities } from "./white-rabbit-summary";
import { readRabbitForm } from "./white-rabbit-form";
import { RabbitModels, rabbitModelBody } from "./white-rabbit-models";
import { errorMessage } from "../services/errors";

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
    cwd: home, windowsHide: true, timeout: args[0] === "--generate" ? 700_000 : 90_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8"
  });
  return JSON.parse(stdout);
}
export function registerWhiteRabbitRoutes(app: FastifyInstance, handle: Handler, ownerOnly: OwnerOnly, runner: Runner = run,
  inspector: Inspector = (call, force) => readRabbitForm(home, call, undefined, force), models = new RabbitModels(home)) {
  // Serialize local registry operations; no separate scheduler or shared task queue.
  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = tail.then(fn);
    tail = next.catch(() => undefined);
    return next;
  }
  // Writing takes minutes: it goes one by one beside the page, which stays usable and shows what is written now.
  const waiting = new Set<string>(), writing = new Set<string>(), failed = new Map<string, string>();
  let writer: Promise<unknown> = Promise.resolve();
  /** Without the owner's answer rabbit.py only asks him; the drafts start after his decision. */
  function write(id: string, flags: string[] = []) {
    waiting.add(id); failed.delete(id);
    writer = writer.then(async () => {
      waiting.delete(id); writing.add(id);
      try { await runner(["--generate", id, ...flags]); }
      catch (error) { failed.set(id, errorMessage(error).slice(0, 400)); }
      finally { writing.delete(id); }
    });
  }
  async function calls(): Promise<Call[]> {
    const snapshot = await runner(["--list"]) as { items?: Call[] };
    return Array.isArray(snapshot.items) ? snapshot.items : [];
  }
  app.get("/api/agent-ops/white-rabbit", handle(async (_ops, identity) => {
    ownerOnly(identity, "Белый Кролик");
    const snapshot = await serial(() => runner(["--list"])) as Record<string, unknown>;
    return { ...snapshot, writing: [...writing], waiting: [...waiting], ...(failed.size ? { failures: Object.fromEntries(failed) } : {}) };
  }));
  app.get("/api/agent-ops/white-rabbit/models", handle(async (_ops, identity) => {
    ownerOnly(identity, "Белый Кролик");
    return models.view();
  }));
  app.put("/api/agent-ops/white-rabbit/models", handle(async (_ops, identity, request, reply) => {
    ownerOnly(identity, "Белый Кролик");
    const parsed = rabbitModelBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "Нужны role и choice {provider, model, effort?} или null." });
    try { return { ok: true, choice: await models.set(parsed.data.role, parsed.data.choice) }; }
    catch (error) { return reply.code(400).send({ ok: false, error: errorMessage(error) }); }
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
    const parsed = idsSchema.extend({ rewrite: z.boolean().optional() }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "Выбери от 1 до 100 корректных опенколлов." });
    const ids = [...new Set(parsed.data.ids)].filter(id => !waiting.has(id) && !writing.has(id));
    // The form is read and the folder is made at once; the model writes afterwards. No form submissions.
    return serial(async () => {
      const selected = await calls();
      const folders: string[] = [], started: string[] = [];
      for (const id of ids) {
        const call = selected.find(i => i.id === id);
        if (!call || ["submitted","accepted","rejected","skipped","ready"].includes(call.status || "")) continue;
        if (call.form_url) await inspector(call);
        const result = await runner(["--folders", id]), made = Array.isArray(result) ? result.filter((x): x is string => typeof x === "string") : [];
        if (!made.length) continue;
        folders.push(...made); started.push(id); write(id, parsed.data.rewrite === true ? ["--rewrite"] : []);
      }
      return { ok: true, folders, started };
    });
  }));
  // 22.12.2026, owner: the rabbit consults him about the work. Ask again, or answer and start writing.
  app.post("/api/agent-ops/white-rabbit/consult", handle(async (_ops, identity, request, reply) => {
    ownerOnly(identity, "Белый Кролик");
    const parsed = z.object({ id: idSchema }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "Некорректный ID." });
    const { id } = parsed.data;
    if (waiting.has(id) || writing.has(id)) return reply.code(409).send({ ok: false, error: "Кролик уже занят этой заявкой." });
    return serial(async () => {
      const made = await runner(["--folders", id]);
      if (!Array.isArray(made) || !made.length) return reply.code(409).send({ ok: false, error: "Эта заявка закрыта." });
      write(id, ["--consult"]);
      return { ok: true };
    });
  }));
  app.post("/api/agent-ops/white-rabbit/decide", handle(async (_ops, identity, request, reply) => {
    ownerOnly(identity, "Белый Кролик");
    const parsed = z.object({ id: idSchema, option: z.number().int().min(0).max(9).optional(), text: z.string().trim().max(2000).optional() }).strict().safeParse(request.body);
    if (!parsed.success || (parsed.data.option === undefined && !parsed.data.text)) return reply.code(400).send({ ok: false, error: "Выбери вариант или напиши свой." });
    const { id, ...answer } = parsed.data;
    if (waiting.has(id) || writing.has(id)) return reply.code(409).send({ ok: false, error: "Кролик уже занят этой заявкой." });
    return serial(async () => {
      try { await runner(["--decide", id, `--answer=${JSON.stringify(answer)}`]); }
      catch { return reply.code(409).send({ ok: false, error: "Решение не сохранено: заявка закрыта или варианты обновились. Обнови страницу." }); }
      write(id);
      return { ok: true };
    });
  }));
}
