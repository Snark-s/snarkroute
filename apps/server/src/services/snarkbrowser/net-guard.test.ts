import { createServer, request as httpRequest, type Server } from "node:http";
import { BlockList, connect } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkUrl, GuardProxy, guardedFetch, isPublicAddress, resolveDestination, type GuardPolicy, type Resolver } from "./net-guard";

const policy: GuardPolicy = { allowedPorts: new Set([80, 443]) };
const fakeDns = (table: Record<string, string[]>): Resolver => async host => {
  const entries = table[host];
  if (!entries) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
  return entries.map(address => ({ address, family: address.includes(":") ? 6 : 4 }));
};

describe("SnarkBrowser network guard", () => {
  it("classifies private, special and public addresses", () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.5", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::10.0.0.1", "2002:0a00:0001::1"])
      expect(isPublicAddress(address), address).toBe(false);
    for (const address of ["93.184.215.14", "77.88.55.88", "2a02:6b8::2:242", "::ffff:8.8.8.8"]) expect(isPublicAddress(address), address).toBe(true);
    expect(isPublicAddress("not-an-ip")).toBe(false);
  });

  it("refuses non-http schemes, credentials, local names and ports before any network", () => {
    expect(checkUrl("file:///C:/Windows/win.ini", policy)).toMatchObject({ ok: false, code: "blocked_scheme" });
    expect(checkUrl("chrome://settings", policy)).toMatchObject({ ok: false, code: "blocked_scheme" });
    expect(checkUrl("http://user:pass@example.com/", policy)).toMatchObject({ ok: false, code: "bad_url" });
    expect(checkUrl("http://localhost/", policy)).toMatchObject({ ok: false, code: "blocked_host" });
    expect(checkUrl("http://printer.local/", policy)).toMatchObject({ ok: false, code: "blocked_host" });
    expect(checkUrl("http://intranet/", policy)).toMatchObject({ ok: false, code: "blocked_host" });
    expect(checkUrl("http://2130706433/", policy)).toMatchObject({ ok: false }); // 127.0.0.1 in decimal
    expect(checkUrl("http://0x7f.1/", policy)).toMatchObject({ ok: false });
    expect(checkUrl("http://[::1]/", policy)).toMatchObject({ ok: false, code: "blocked_address" });
    expect(checkUrl("http://example.com:4317/", policy)).toMatchObject({ ok: false, code: "blocked_port" });
    expect(checkUrl("https://forms.yandex.ru/u/abc/", policy)).toMatchObject({ ok: true, port: 443 });
  });

  it("refuses a public-looking name that resolves (even partly) to a private address", async () => {
    const dns = fakeDns({ "rebind.example": ["93.184.215.14", "127.0.0.1"], "ok.example": ["93.184.215.14"], "inner.example": ["10.0.0.7"] });
    expect(await resolveDestination("rebind.example", 443, policy, dns)).toMatchObject({ ok: false, code: "blocked_address" });
    expect(await resolveDestination("inner.example", 443, policy, dns)).toMatchObject({ ok: false, code: "blocked_address" });
    expect(await resolveDestination("missing.example", 443, policy, dns)).toMatchObject({ ok: false, code: "dns_error" });
    expect(await resolveDestination("ok.example", 443, policy, dns)).toEqual({ ok: true, address: "93.184.215.14", family: 4 });
  });

  describe("proxy and plain fetch against a loopback fixture", () => {
    let target: Server;
    let port = 0;
    let allowLoopback: GuardPolicy;
    beforeAll(async () => {
      target = createServer((request, response) => {
        if (request.url === "/redirect-private") { response.writeHead(302, { location: "http://inner.example/" }); response.end(); return; }
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<html><head><title>Фикстура</title></head><body><p>Привет</p></body></html>");
      });
      await new Promise<void>(resolve => target.listen(0, "127.0.0.1", () => resolve()));
      port = (target.address() as { port: number }).port;
      const extra = new BlockList();
      extra.addAddress("127.0.0.1");
      allowLoopback = { allowedPorts: new Set([port]), extraAllowed: extra };
    });
    afterAll(() => new Promise<void>(resolve => target.close(() => resolve())));

    it("needs its per-launch credential and pins the checked address", async () => {
      const proxy = new GuardProxy(allowLoopback, fakeDns({ "fixture.example": ["127.0.0.1"], "inner.example": ["10.0.0.7"] }));
      const proxyPort = await proxy.start();
      const get = (path: string, auth: boolean) => new Promise<number>((resolve, reject) => {
        const request = httpRequest({ host: "127.0.0.1", port: proxyPort, path, headers: auth ? { "proxy-authorization": "Basic " + Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64") } : {} }, response => { response.resume(); resolve(response.statusCode ?? 0); });
        request.on("error", reject);
        request.end();
      });
      expect(await get(`http://fixture.example:${port}/`, false)).toBe(407);
      expect(await get(`http://fixture.example:${port}/`, true)).toBe(200);
      expect(await get(`http://inner.example:${port}/`, true)).toBe(403);
      expect(proxy.denialFor("inner.example", 0)).toMatchObject({ code: "blocked_address" });
      // CONNECT to a private destination is refused before any upstream connection.
      const status = await new Promise<string>(resolve => {
        const socket = connect(proxyPort, "127.0.0.1", () => socket.write(`CONNECT inner.example:${port} HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}\r\n\r\n`));
        socket.once("data", chunk => { resolve(chunk.toString().split("\r\n")[0]); socket.destroy(); });
      });
      expect(status).toContain("403");
      await proxy.stop();
    });

    it("re-checks every redirect hop of a plain fetch", async () => {
      const dns = fakeDns({ "fixture.example": ["127.0.0.1"], "inner.example": ["10.0.0.7"] });
      const ok = await guardedFetch(`http://fixture.example:${port}/`, { policy: allowLoopback, resolver: dns });
      expect(ok).toMatchObject({ ok: true, status: 200 });
      const redirected = await guardedFetch(`http://fixture.example:${port}/redirect-private`, { policy: { ...allowLoopback, allowedPorts: new Set([port, 80]) }, resolver: dns });
      expect(redirected).toMatchObject({ ok: false, code: "blocked_address" });
      expect(redirected.redirects).toHaveLength(1);
    });
  });
});
