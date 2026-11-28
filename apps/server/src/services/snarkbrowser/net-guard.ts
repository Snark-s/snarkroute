import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, connect, isIP, type Socket } from "node:net";
import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * SnarkBrowser network guard. Every byte Chromium sends goes through a loopback proxy owned by this module,
 * so every request — the page, its redirects, subresources, XHR, WebSocket, service-worker fetches — is
 * checked here: the destination name is resolved by us, every resolved address must be public, and the
 * connection is made to exactly the address we checked (no DNS-rebinding window between check and use).
 * The plain-HTTP reader (`guardedFetch`) uses the same rules and the same pinned lookup.
 */

export type GuardPolicy = {
  /** Ports a page may reach. */
  allowedPorts: Set<number>;
  /** Tests only: extra addresses treated as public (for example a loopback fixture server). */
  extraAllowed?: BlockList;
};

export type GuardDecision = { ok: true; address: string; family: 4 | 6 } | { ok: false; code: GuardCode; reason: string };
export type GuardCode = "blocked_scheme" | "blocked_host" | "blocked_address" | "blocked_port" | "dns_error" | "bad_url";

const PRIVATE = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]
] as const) PRIVATE.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], ["2001:db8::", 32], ["100::", 64], ["2001::", 23]
] as const) PRIVATE.addSubnet(net, prefix, "ipv6");

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".intranet", ".lan", ".home", ".corp", ".home.arpa", ".test", ".invalid", ".onion"];

export function defaultPolicy(env: NodeJS.ProcessEnv = process.env): GuardPolicy {
  const ports = (env.SNARKBROWSER_ALLOWED_PORTS ?? "80,443,8080,8443").split(",").map(value => Number(value.trim())).filter(port => Number.isInteger(port) && port > 0 && port < 65536);
  return { allowedPorts: new Set(ports.length ? ports : [80, 443]) };
}

/** Embedded IPv4 of IPv4-mapped (::ffff:a.b.c.d), NAT64 (64:ff9b::/96) and 6to4 (2002::/16) addresses. */
function embeddedIpv4(address: string): string | undefined {
  const lower = address.toLowerCase();
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/) ?? lower.match(/^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  const hex = lower.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) { const a = parseInt(hex[1], 16), b = parseInt(hex[2], 16); return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`; }
  const sixToFour = lower.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/);
  if (sixToFour) { const a = parseInt(sixToFour[1], 16), b = parseInt(sixToFour[2], 16); return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`; }
  return undefined;
}

export function isPublicAddress(address: string, policy?: GuardPolicy): boolean {
  const family = isIP(address);
  if (!family) return false;
  const type = family === 4 ? "ipv4" : "ipv6";
  if (policy?.extraAllowed?.check(address, type)) return true;
  if (PRIVATE.check(address, type)) return false;
  if (family === 6) {
    const v4 = embeddedIpv4(address);
    if (v4) return isPublicAddress(v4, policy);
    if (/^::(\d+\.){3}\d+$/.test(address)) return false; // deprecated IPv4-compatible
  }
  return true;
}

export function checkHostName(host: string): GuardDecision | undefined {
  const name = host.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!name) return { ok: false, code: "bad_url", reason: "пустое имя хоста" };
  if (isIP(name)) return undefined;
  if (name === "localhost" || BLOCKED_SUFFIXES.some(suffix => name.endsWith(suffix))) return { ok: false, code: "blocked_host", reason: `имя ${name} относится к локальной сети` };
  if (!name.includes(".")) return { ok: false, code: "blocked_host", reason: `одноуровневое имя ${name} резолвится во внутренней сети` };
  // Decimal/hex/octal IPv4 spellings ("2130706433", "0x7f.1") — WHATWG URL already normalises them, refuse leftovers.
  if (/^(0x[0-9a-f]+|\d+)(\.(0x[0-9a-f]+|\d+)){0,3}$/i.test(name)) return { ok: false, code: "blocked_host", reason: "числовая запись адреса" };
  return undefined;
}

export type Resolver = (host: string) => Promise<Array<{ address: string; family: number }>>;
export const systemResolver: Resolver = host => dnsLookup(host, { all: true, verbatim: true });

/** Resolve and validate one destination. Every resolved address must be public; the first one is used. */
export async function resolveDestination(host: string, port: number, policy: GuardPolicy, resolver: Resolver = systemResolver): Promise<GuardDecision> {
  if (!policy.allowedPorts.has(port)) return { ok: false, code: "blocked_port", reason: `порт ${port} не разрешён (разрешены ${[...policy.allowedPorts].join(", ")})` };
  const named = checkHostName(host);
  if (named) return named;
  const bare = host.replace(/^\[|\]$/g, "");
  let addresses: Array<{ address: string; family: number }>;
  if (isIP(bare)) addresses = [{ address: bare, family: isIP(bare) }];
  else {
    try { addresses = await resolver(bare); }
    catch (error) { return { ok: false, code: "dns_error", reason: `DNS: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}` }; }
  }
  if (!addresses.length) return { ok: false, code: "dns_error", reason: "DNS не вернул адресов" };
  const bad = addresses.find(entry => !isPublicAddress(entry.address, policy));
  if (bad) return { ok: false, code: "blocked_address", reason: `${bare} указывает на непубличный адрес ${bad.address}` };
  const chosen = addresses.find(entry => entry.family === 4) ?? addresses[0];
  return { ok: true, address: chosen.address, family: chosen.family === 6 ? 6 : 4 };
}

/** Static URL check before any network: scheme, credentials, host syntax, port. */
export function checkUrl(raw: string, policy: GuardPolicy): { ok: true; url: URL; port: number } | { ok: false; code: GuardCode; reason: string } {
  let url: URL;
  try { url = new URL(raw); } catch { return { ok: false, code: "bad_url", reason: "некорректный URL" }; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, code: "blocked_scheme", reason: `схема ${url.protocol} запрещена: только публичные http/https` };
  if (url.username || url.password) return { ok: false, code: "bad_url", reason: "логин и пароль в URL запрещены" };
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!policy.allowedPorts.has(port)) return { ok: false, code: "blocked_port", reason: `порт ${port} не разрешён` };
  const named = checkHostName(url.hostname);
  if (named && !named.ok) return named;
  const bare = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(bare) && !isPublicAddress(bare, policy)) return { ok: false, code: "blocked_address", reason: `адрес ${bare} непубличный` };
  return { ok: true, url, port };
}

export type Denial = { at: number; host: string; code: GuardCode; reason: string };

/**
 * Loopback HTTP proxy for Chromium. Requires a per-launch random credential, so no other local process can
 * use it. CONNECT tunnels (HTTPS, WSS) and absolute-URI HTTP requests are both resolved and pinned here.
 */
export class GuardProxy {
  readonly username = "snarkbrowser";
  readonly password = randomBytes(18).toString("base64url");
  private server?: Server;
  private sockets = new Set<Socket>();
  readonly denials: Denial[] = [];
  bytesIn = 0;
  bytesOut = 0;
  connections = 0;

  constructor(private readonly policy: GuardPolicy, private readonly resolver: Resolver = systemResolver) {}

  get port(): number { const address = this.server?.address(); return typeof address === "object" && address ? address.port : 0; }

  async start(): Promise<number> {
    if (this.server) return this.port;
    const server = createServer((request, response) => void this.forward(request, response));
    server.on("connect", (request, socket, head) => void this.tunnel(request, socket as Socket, head));
    server.on("upgrade", (_request, socket) => { (socket as Socket).end("HTTP/1.1 403 Forbidden\r\n\r\n"); });
    server.on("connection", socket => { this.sockets.add(socket); socket.on("close", () => this.sockets.delete(socket)); });
    server.on("clientError", (_error, socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
    this.server = server;
    return this.port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  }

  /** Recent refusals for a host (used to explain a failed subresource or navigation). */
  denialFor(host: string, since: number): Denial | undefined {
    const name = host.replace(/^\[|\]$/g, "").toLowerCase();
    return [...this.denials].reverse().find(entry => entry.host === name && entry.at >= since);
  }

  private deny(host: string, code: GuardCode, reason: string): void {
    this.denials.push({ at: Date.now(), host: host.replace(/^\[|\]$/g, "").toLowerCase(), code, reason });
    if (this.denials.length > 500) this.denials.splice(0, this.denials.length - 500);
  }

  private authorized(request: IncomingMessage): boolean {
    const header = request.headers["proxy-authorization"];
    if (typeof header !== "string" || !header.startsWith("Basic ")) return false;
    const expected = Buffer.from(`${this.username}:${this.password}`);
    const given = Buffer.from(Buffer.from(header.slice(6), "base64").toString("utf8"));
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private async tunnel(request: IncomingMessage, client: Socket, head: Buffer): Promise<void> {
    client.on("error", () => client.destroy());
    if (!this.authorized(request)) { client.end("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"snarkbrowser\"\r\n\r\n"); return; }
    const target = request.url ?? "";
    const match = target.match(/^\[?([^\]]+?)\]?:(\d+)$/);
    if (!match) { client.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return; }
    const [, host, portText] = match;
    const decision = await resolveDestination(host, Number(portText), this.policy, this.resolver);
    if (!decision.ok) { this.deny(host, decision.code, decision.reason); client.end(`HTTP/1.1 403 Forbidden\r\nX-SnarkBrowser-Denied: ${decision.code}\r\n\r\n`); return; }
    this.connections++;
    const upstream = connect({ host: decision.address, port: Number(portText), family: decision.family, timeout: 20_000 });
    upstream.on("timeout", () => upstream.destroy());
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.on("data", chunk => { this.bytesIn += chunk.length; });
      client.on("data", chunk => { this.bytesOut += chunk.length; });
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => { if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
    upstream.on("close", () => client.destroy());
    client.on("close", () => upstream.destroy());
  }

  private async forward(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.authorized(request)) { response.writeHead(407, { "Proxy-Authenticate": "Basic realm=\"snarkbrowser\"" }).end(); return; }
    let url: URL;
    try { url = new URL(request.url ?? ""); } catch { response.writeHead(400).end(); return; }
    if (url.protocol !== "http:") { response.writeHead(400).end(); return; }
    const port = url.port ? Number(url.port) : 80;
    const decision = await resolveDestination(url.hostname, port, this.policy, this.resolver);
    if (!decision.ok) { this.deny(url.hostname, decision.code, decision.reason); response.writeHead(403, { "X-SnarkBrowser-Denied": decision.code }).end(); return; }
    this.connections++;
    const headers = { ...request.headers };
    delete headers["proxy-authorization"];
    delete headers["proxy-connection"];
    const upstream = httpRequest({ host: decision.address, port, family: decision.family, method: request.method, path: url.pathname + url.search, headers, timeout: 30_000, setHost: false }, answer => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.on("data", chunk => { this.bytesIn += chunk.length; });
      answer.pipe(response);
    });
    upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
    upstream.on("error", () => { if (!response.headersSent) response.writeHead(502); response.end(); });
    request.pipe(upstream);
  }
}

export type FetchHop = { url: string; status?: number; location?: string };
export type FetchOutcome =
  | { ok: true; url: string; status: number; headers: Record<string, string>; body: Buffer; truncated: boolean; redirects: FetchHop[]; ms: number }
  | { ok: false; code: GuardCode | "timeout" | "network_error" | "too_many_redirects" | "tls_error"; reason: string; url: string; redirects: FetchHop[]; ms: number };

/** Plain HTTP GET through the guard: every redirect hop is re-checked and pinned. */
export async function guardedFetch(raw: string, options: { policy: GuardPolicy; resolver?: Resolver; timeoutMs?: number; maxBytes?: number; maxRedirects?: number; userAgent?: string; signal?: AbortSignal }): Promise<FetchOutcome> {
  const started = Date.now();
  const redirects: FetchHop[] = [];
  const deadline = started + (options.timeoutMs ?? 15_000);
  let current = raw;
  for (let hop = 0; hop <= (options.maxRedirects ?? 6); hop++) {
    const checked = checkUrl(current, options.policy);
    if (!checked.ok) return { ok: false, code: checked.code, reason: checked.reason, url: current, redirects, ms: Date.now() - started };
    const decision = await resolveDestination(checked.url.hostname, checked.port, options.policy, options.resolver);
    if (!decision.ok) return { ok: false, code: decision.code, reason: decision.reason, url: current, redirects, ms: Date.now() - started };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: false, code: "timeout", reason: "время ожидания истекло", url: current, redirects, ms: Date.now() - started };
    const answer = await new Promise<{ status: number; headers: Record<string, string>; body: Buffer; truncated: boolean } | { error: string; code: "timeout" | "network_error" | "tls_error" }>(resolve => {
      const transport = checked.url.protocol === "https:" ? httpsRequest : httpRequest;
      const request = transport({
        host: decision.address, servername: isIP(checked.url.hostname) ? undefined : checked.url.hostname, port: checked.port, family: decision.family,
        method: "GET", path: checked.url.pathname + checked.url.search, timeout: remaining, signal: options.signal,
        headers: { host: checked.url.host, "user-agent": options.userAgent ?? "SnarkBrowser/1.0 (+local; read-only)", accept: "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5", "accept-language": "ru-RU,ru;q=0.9,en;q=0.7", "accept-encoding": "identity" }
      }, response => {
        const chunks: Buffer[] = [];
        let size = 0, truncated = false;
        const limit = options.maxBytes ?? 3_000_000;
        response.on("data", (chunk: Buffer) => {
          if (truncated) return;
          size += chunk.length;
          if (size > limit) { truncated = true; chunks.push(chunk.subarray(0, chunk.length - (size - limit))); response.destroy(); return; }
          chunks.push(chunk);
        });
        const finish = () => resolve({ status: response.statusCode ?? 0, headers: Object.fromEntries(Object.entries(response.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(", ") : String(value ?? "")])), body: Buffer.concat(chunks), truncated });
        response.on("end", finish);
        response.on("close", finish);
        response.on("error", () => finish());
      });
      request.on("timeout", () => request.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
      request.on("error", error => {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        resolve({ error: `${code || "error"}: ${error.message}`.slice(0, 300), code: code === "ETIMEDOUT" || /timeout/i.test(error.message) ? "timeout" : /CERT|SSL|TLS/i.test(code + error.message) ? "tls_error" : "network_error" });
      });
      request.end();
    });
    if ("error" in answer) return { ok: false, code: answer.code, reason: answer.error, url: current, redirects, ms: Date.now() - started };
    if ([301, 302, 303, 307, 308].includes(answer.status) && answer.headers.location) {
      const next = new URL(answer.headers.location, current).toString();
      redirects.push({ url: current, status: answer.status, location: next });
      current = next;
      continue;
    }
    return { ok: true, url: current, status: answer.status, headers: answer.headers, body: answer.body, truncated: answer.truncated, redirects, ms: Date.now() - started };
  }
  return { ok: false, code: "too_many_redirects", reason: "слишком много перенаправлений", url: current, redirects, ms: Date.now() - started };
}
