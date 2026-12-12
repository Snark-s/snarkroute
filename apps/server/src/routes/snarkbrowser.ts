import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join, normalize } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { snarkBrowser, type SnarkBrowserService } from "../services/snarkbrowser/service";
import { BrowserBoundaryError, stepsSchema } from "../services/snarkbrowser/actions";
import { agentOpsInstance } from "../agent-ops";
import { resolveHttpIdentity } from "./agent-ops";
import { browserModes, liveControlSchema, liveInputSchema, liveTabId } from "../services/snarkbrowser/live-tabs";

/**
 * HTTP surface of SnarkBrowser for SnarkBridge (ChatGPT and other bridge clients), the launcher tile and scripts.
 * Status without URLs is open to the loopback; reads need the SnarkRoute MCP token (bridge, agents) or the
 * launcher token. The local HTTP boundary already refuses non-loopback hosts and browser origins.
 */

function same(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const left = createHash("sha256").update(a).digest(), right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

function caller(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  const bearer = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
  if (!bearer) return undefined;
  const agent = typeof request.headers["x-snarkroute-agent"] === "string" ? String(request.headers["x-snarkroute-agent"]).slice(0, 80) : "http";
  if (same(bearer, process.env.SNARKROUTE_MCP_TOKEN)) return `mcp:${agent}`;
  if (same(bearer, process.env.SNARKROUTE_LAUNCHER_TOKEN)) return "owner:launcher";
  return undefined;
}

const include = z.object({ text: z.boolean().optional(), links: z.boolean().optional(), outline: z.boolean().optional(), aria: z.boolean().optional(), form: z.boolean().optional(), screenshot: z.boolean().optional() }).optional();
const sessionId = z.string().uuid();
const taskId = z.string().min(1).max(80);
const readSchema = z.object({
  url: z.string().url().max(4096).optional(), include, mode: z.enum(["auto", "fetch", "browser"]).optional(),
  browserMode: browserModes.optional(), tabId: liveTabId.optional(),
  waitForSelector: z.string().max(500).optional(), waitMs: z.number().int().min(0).max(30_000).optional(), timeoutMs: z.number().int().min(3000).max(120_000).optional(),
  maxChars: z.number().int().min(500).max(100_000).optional(), maxLinks: z.number().int().min(0).max(500).optional(), selector: z.string().max(500).optional(),
  scroll: z.boolean().optional(), formPages: z.boolean().optional(), expandDropdowns: z.boolean().optional(), script: z.string().min(1).max(20_000).optional(),
  tool: z.string().max(60).optional(), preview: z.boolean().optional(), session: sessionId.optional(), taskId: taskId.optional()
});
const actionSchema = readSchema.omit({ script: true, mode: true }).extend({ steps: stepsSchema, taskId, effectKey: z.string().min(1).max(80).optional() }).strict();
const liveAgentSchema = z.object({ taskId, tabId: liveTabId.optional(),
  action: z.enum(["list", "status", "handoff", "close"]).default("list") }).strict()
  .refine(({ tabId, action }) => Boolean(tabId) === (action !== "list"));

async function owner(request: FastifyRequest) {
  const ops = await agentOpsInstance();
  return caller(request) === "owner:launcher" || Boolean(ops && resolveHttpIdentity(ops, request).kind === "owner");
}

function agentToken(request: FastifyRequest) {
  const token = request.headers["x-snarkroute-agent-token"];
  return typeof token === "string" && token.length <= 4096 ? token : undefined;
}

function boundaryError(reply: FastifyReply, error: unknown) {
  if (error instanceof BrowserBoundaryError) return reply.send({ ok: false, error: { code: error.code, message: error.message } });
  return reply.code(500).send({ ok: false, error: { code: "internal_error", message: "Операция SnarkBrowser не выполнена." } });
}

export function registerSnarkBrowserRoutes(app: FastifyInstance, service: () => SnarkBrowserService = snarkBrowser): void {
  const authorized = (request: FastifyRequest, reply: FastifyReply): string | undefined => {
    const who = caller(request);
    if (!who) void reply.code(401).send({ ok: false, error: "SnarkBrowser: нужен токен SnarkRoute MCP или лаунчера" });
    return who;
  };

  app.get("/api/snarkbrowser/status", async request => service().status(Boolean(caller(request))));

  for (const [path, kind] of [["/api/snarkbrowser/read", "read"], ["/api/snarkbrowser/web-read", "web"]] as const) {
    app.post(path, async (request, reply) => {
      const who = caller(request) ?? (agentToken(request) ? "task" : authorized(request, reply));
      if (!who) return reply;
      const parsed = readSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ ok: false, error: parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ") });
      const { preview, tool, ...input } = parsed.data;
      const call = { ...input, imagePreview: preview, client: who, caller: { agentId: who, token: agentToken(request) } };
      if (who === "task" && !input.session && !input.tabId && input.browserMode !== "shared") return reply.code(401).send({ ok: false, error: "Для публичного чтения нужен токен MCP." });
      if (!input.url && !input.tabId) return reply.code(400).send({ ok: false, error: "Укажите URL или ID совместной вкладки." });
      if (input.tabId || input.browserMode === "shared") reply.header("cache-control", "no-store");
      const result = kind === "web" ? await service().webRead({ ...call, tool: tool ?? "web_read" }) : await service().read({ ...call, tool: tool ?? "read" });
      // Previews are big; callers that can show images ask for them explicitly.
      const strip = (value: unknown) => { const shot = (value as { screenshot?: { preview?: unknown } } | undefined)?.screenshot; if (shot && !preview) delete shot.preview; };
      strip(result);
      if ("attempts" in result) strip(result.result);
      return result;
    });
  }

  app.post("/api/snarkbrowser/act", async (request, reply) => {
    const token = agentToken(request);
    if (!token) return reply.code(401).send({ ok: false, error: { code: "task_required", message: "Требуется токен действующей задачи." } });
    const parsed = actionSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: { code: "bad_request", message: "Некорректный сценарий браузера." } });
    const { preview, tool, ...input } = parsed.data;
    const agentId = caller(request) ?? "task";
    reply.header("cache-control", "no-store");
    const result = await service().read({ ...input, imagePreview: preview, caller: { agentId, token }, client: agentId, tool: "snarkbrowser_act" });
    if (!preview && result.screenshot) delete result.screenshot.preview;
    return result;
  });
  app.post("/api/snarkbrowser/sessions", async (request, reply) => {
    const token = agentToken(request);
    const parsed = z.object({ taskId }).safeParse(request.body);
    if (!token || !parsed.success) return reply.code(401).send({ ok: false, error: { code: "task_required", message: "Требуется токен действующей задачи." } });
    try { return { ok: true, sessions: await service().availableSessions({ agentId: caller(request) ?? "task", token }, parsed.data.taskId) }; }
    catch (error) { return boundaryError(reply, error); }
  });
  app.post("/api/snarkbrowser/live", async (request, reply) => {
    const token = agentToken(request);
    if (!token) return reply.code(401).send({ ok: false, error: { code: "task_required", message: "Требуется подписанный допуск задачи." } });
    const parsed = liveAgentSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: { code: "bad_request", message: "Некорректная команда вкладки." } });
    const { taskId, tabId, action } = parsed.data;
    try {
      reply.header("cache-control", "no-store");
      return { ok: true, ...await service().liveAgent({ agentId: caller(request) ?? "task", token }, taskId, tabId, action) };
    } catch (error) { return boundaryError(reply, error); }
  });

  const ownerRoute = (method: "GET" | "POST" | "DELETE", path: string, handle: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => {
    app.route({ method, url: "/api/snarkbrowser/owner" + path, handler: async (request, reply) => {
      try {
        if (!await owner(request)) return reply.code(403).send({ ok: false, error: { code: "blocked_by_policy", message: "Действие доступно владельцу из Мастерской." } });
        return await handle(request, reply);
      } catch (error) { return boundaryError(reply, error); }
    } });
  };
  ownerRoute("GET", "", async () => ({ ok: true, ...await service().ownerBrowserStatus() }));
  ownerRoute("GET", "/live", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return { ok: true, ...await service().liveOwnerStatus() };
  });
  ownerRoute("POST", "/live/mode", async (request, reply) => {
    const parsed = z.object({ mode: browserModes }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: { message: "Выберите режим браузера." } });
    return { ok: true, mode: await service().setLiveMode(parsed.data.mode) };
  });
  ownerRoute("GET", "/live/:id/frame", async (request, reply) => {
    const parsed = liveTabId.safeParse((request.params as { id: string }).id);
    if (!parsed.success) return reply.code(400).send({ ok: false });
    const frame = await service().liveFrame(parsed.data);
    reply.header("cache-control", "no-store");
    return frame ? reply.type("image/jpeg").send(frame) : reply.code(204).send();
  });
  ownerRoute("POST", "/live/:id/control", async (request, reply) => {
    const id = liveTabId.safeParse((request.params as { id: string }).id);
    const body = z.object({ control: liveControlSchema }).strict().safeParse(request.body);
    if (!id.success || !body.success) return reply.code(400).send({ ok: false, error: { message: "Некорректная команда управления." } });
    const tab = await service().liveControl(id.data, body.data.control);
    return { ok: true, tab };
  });
  ownerRoute("POST", "/live/:id/input", async (request, reply) => {
    const id = liveTabId.safeParse((request.params as { id: string }).id);
    const envelope = z.object({ revision: z.number().int().nonnegative(), event: liveInputSchema }).strict().safeParse(request.body);
    if (!id.success || !envelope.success) return reply.code(400).send({ ok: false, error: { message: "Некорректное событие ввода." } });
    reply.header("cache-control", "no-store");
    return { ok: true, tab: await service().liveInput(id.data, { ...envelope.data.event, revision: envelope.data.revision }) };
  });
  ownerRoute("POST", "/login", async (request, reply) => {
    const parsed = z.union([z.object({ url: z.string().url().max(4096), account: z.string().trim().min(1).max(120) }).strict(), z.object({ id: sessionId }).strict()]).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: { message: "Укажите сайт и аккаунт или выберите сохранённый сеанс." } });
    return { ok: true, login: await service().openLogin(parsed.data) };
  });
  ownerRoute("POST", "/login/:id", async (request, reply) => {
    const parsed = z.object({ save: z.boolean() }).safeParse(request.body);
    const id = sessionId.safeParse((request.params as { id: string }).id);
    if (!parsed.success || !id.success) return reply.code(400).send({ ok: false, error: { message: "Некорректное завершение входа." } });
    await service().finishLogin(id.data, parsed.data.save);
    return { ok: true };
  });
  ownerRoute("DELETE", "/sessions/:id", async (request, reply) => {
    const id = sessionId.safeParse((request.params as { id: string }).id);
    if (!id.success) return reply.code(400).send({ ok: false, error: { message: "Некорректный сеанс." } });
    await service().forgetSession(id.data);
    return { ok: true };
  });
  ownerRoute("POST", "/stop", async (request, reply) => {
    const parsed = z.object({ stopped: z.boolean() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: { message: "Укажите состояние выключателя." } });
    service().stopActions(parsed.data.stopped);
    return { ok: true, stopped: parsed.data.stopped };
  });
  ownerRoute("POST", "/limit", async (request, reply) => {
    const parsed = z.object({ host: z.string().max(253).regex(/^[a-z0-9.-]+$/), max: z.number().int().min(0).max(1000) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: { message: "Укажите сайт и предел от 0 до 1000." } });
    await service().setSiteLimit(parsed.data.host, parsed.data.max);
    return { ok: true };
  });
  ownerRoute("GET", "/screenshots/:day/:file", async (request, reply) => {
    const { day, file } = request.params as { day: string; file: string };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^sb-[a-z0-9-]+\.png$/.test(file)) return reply.code(400).send({ ok: false, error: "bad name" });
    const path = join(service().config.dataDir, "private-screenshots", day, file);
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile()) return reply.code(404).send({ ok: false, error: "not found" });
    return reply.type("image/png").header("content-length", info.size).header("cache-control", "no-store").send(createReadStream(path));
  });

  app.post("/api/snarkbrowser/restart", async (request, reply) => {
    if (!await owner(request)) return reply.code(403).send({ ok: false, error: "Требуется владелец." });
    await service().restart();
    return { ok: true, status: service().status() };
  });

  /** Crash-recovery check: hard-kill Chromium (the next read must relaunch it). Owner/launcher or MCP only. */
  app.post("/api/snarkbrowser/kill-browser", async (request, reply) => {
    if (!await owner(request)) return reply.code(403).send({ ok: false, error: "Требуется владелец." });
    const pid = await service().browserPid();
    if (!pid) return { ok: true, killed: false, reason: "Chromium не запущен" };
    try { process.kill(pid, "SIGKILL"); } catch (error) { return reply.code(500).send({ ok: false, error: String(error) }); }
    return { ok: true, killed: true, pid };
  });

  app.get<{ Params: { day: string; file: string } }>("/api/snarkbrowser/screenshots/:day/:file", async (request, reply) => {
    if (!authorized(request, reply)) return reply;
    const { day, file } = request.params;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^sb-[a-z0-9-]+\.png$/.test(file)) return reply.code(400).send({ ok: false, error: "bad name" });
    const path = normalize(join(service().config.dataDir, "screenshots", day, file));
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile()) return reply.code(404).send({ ok: false, error: "not found" });
    return reply.type("image/png").header("content-length", info.size).send(createReadStream(path));
  });

  app.addHook("onClose", async () => { await service().close(); });
}
