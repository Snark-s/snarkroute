import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join, normalize } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { snarkBrowser, type SnarkBrowserService } from "../services/snarkbrowser/service";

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
const readSchema = z.object({
  url: z.string().url().max(4096), include, mode: z.enum(["auto", "fetch", "browser"]).optional(),
  waitForSelector: z.string().max(500).optional(), waitMs: z.number().int().min(0).max(30_000).optional(), timeoutMs: z.number().int().min(3000).max(120_000).optional(),
  maxChars: z.number().int().min(500).max(100_000).optional(), maxLinks: z.number().int().min(0).max(500).optional(), selector: z.string().max(500).optional(),
  scroll: z.boolean().optional(), formPages: z.boolean().optional(), expandDropdowns: z.boolean().optional(), script: z.string().min(1).max(20_000).optional(),
  tool: z.string().max(60).optional(), preview: z.boolean().optional()
});

export function registerSnarkBrowserRoutes(app: FastifyInstance, service: () => SnarkBrowserService = snarkBrowser): void {
  const authorized = (request: FastifyRequest, reply: FastifyReply): string | undefined => {
    const who = caller(request);
    if (!who) void reply.code(401).send({ ok: false, error: "SnarkBrowser: нужен токен SnarkRoute MCP или лаунчера" });
    return who;
  };

  app.get("/api/snarkbrowser/status", async request => service().status(Boolean(caller(request))));

  for (const [path, kind] of [["/api/snarkbrowser/read", "read"], ["/api/snarkbrowser/web-read", "web"]] as const) {
    app.post(path, async (request, reply) => {
      const who = authorized(request, reply);
      if (!who) return reply;
      const parsed = readSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ ok: false, error: parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ") });
      const { preview, tool, ...input } = parsed.data;
      const result = kind === "web" ? await service().webRead({ ...input, client: who, tool: tool ?? "web_read" }) : await service().read({ ...input, client: who, tool: tool ?? "read" });
      // Previews are big; callers that can show images ask for them explicitly.
      const strip = (value: unknown) => { const shot = (value as { screenshot?: { preview?: unknown } } | undefined)?.screenshot; if (shot && !preview) delete shot.preview; };
      strip(result);
      if ("attempts" in result) strip(result.result);
      return result;
    });
  }

  app.post("/api/snarkbrowser/restart", async (request, reply) => {
    if (!authorized(request, reply)) return reply;
    await service().restart();
    return { ok: true, status: service().status() };
  });

  /** Crash-recovery check: hard-kill Chromium (the next read must relaunch it). Owner/launcher or MCP only. */
  app.post("/api/snarkbrowser/kill-browser", async (request, reply) => {
    if (!authorized(request, reply)) return reply;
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
