import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import type { SnarkBrowserService } from "../services/snarkbrowser/service";
import { registerSnarkBrowserRoutes } from "./snarkbrowser";

it("keeps login, stopping and screenshots under owner authorization", async () => {
  vi.stubEnv("SNARKROUTE_MCP_TOKEN", "fixture-mcp");
  vi.stubEnv("SNARKROUTE_LAUNCHER_TOKEN", "fixture-launcher");
  const app = Fastify();
  const openLogin = vi.fn(async () => ({ id: "fixture", host: "example.com", account: "Test" }));
  const stopActions = vi.fn();
  const service = { close: async () => undefined, openLogin, stopActions } as unknown as SnarkBrowserService;
  registerSnarkBrowserRoutes(app, () => service);
  try {
    const payload = { url: "https://example.com/edit", account: "Test" };
    const login = "/api/snarkbrowser/owner/login";
    const stop = "/api/snarkbrowser/owner/stop";
    const mcp = { authorization: "Bearer fixture-mcp" }, owner = { authorization: "Bearer fixture-launcher" };
    expect((await app.inject({ method: "POST", url: login, headers: mcp, payload })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: stop, headers: mcp, payload: { stopped: false } })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/snarkbrowser/owner/screenshots/2026-12-06/sb-test.png", headers: mcp })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/snarkbrowser/act", headers: mcp, payload: {} })).statusCode).toBe(401);
    const tab = "/api/snarkbrowser/owner/live/2afe98a0-bcf6-4a8c-a057-fd65830ec206";
    expect((await app.inject({ method: "GET", url: tab + "/frame", headers: mcp })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: tab + "/control", headers: mcp, payload: { control: "take" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: tab + "/input", payload: { revision: 1, event: { type: "text", text: "unauthorized" } } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/snarkbrowser/live", headers: mcp, payload: { taskId: "fixture" } })).statusCode).toBe(401);
    expect(openLogin).not.toHaveBeenCalled();
    expect(stopActions).not.toHaveBeenCalled();
    expect((await app.inject({ method: "POST", url: login, headers: owner, payload })).json()).toMatchObject({ ok: true, login: { host: "example.com" } });
    expect((await app.inject({ method: "POST", url: stop, headers: owner, payload: { stopped: true } })).json()).toMatchObject({ ok: true, stopped: true });
    expect(stopActions).toHaveBeenCalledTimes(1);
    expect(stopActions).toHaveBeenCalledWith(true);
  } finally {
    await app.close();
    vi.unstubAllEnvs();
  }
});
