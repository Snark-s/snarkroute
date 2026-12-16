import { EventEmitter } from "node:events";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const observations = vi.hoisted(() => ({
  connect: vi.fn(), cozy: vi.fn(), stopCozy: vi.fn(), revision: vi.fn(), update: vi.fn()
}));
vi.mock("node:net", async original => ({
  ...await original<typeof import("node:net")>(), createConnection: observations.connect
}));
vi.mock("../services/cozyclay-workshop", async original => ({
  ...await original<typeof import("../services/cozyclay-workshop")>(),
  readCozyClayStatus: observations.cozy, stopCozyClay: observations.stopCozy
}));
vi.mock("../services/autonomous-apps", async original => ({
  ...await original<typeof import("../services/autonomous-apps")>(),
  readAutonomousAppStatus: async () => ({ state: "stopped", running: false })
}));
vi.mock("../services/stable-diffusion-local", async original => ({
  ...await original<typeof import("../services/stable-diffusion-local")>(),
  readStableDiffusionStatus: async () => ({ state: "stopped", online: false })
}));
vi.mock("../services/yue2-studio", async original => ({
  ...await original<typeof import("../services/yue2-studio")>(),
  readYue2StudioStatus: async () => ({ status: "stopped", running: false })
}));
vi.mock("../services/secretary-inbox", async original => ({
  ...await original<typeof import("../services/secretary-inbox")>(),
  readSecretaryInbox: async () => ({ pending: null })
}));
vi.mock("../services/service-logs", async original => ({
  ...await original<typeof import("../services/service-logs")>(), startServiceLogMaintenance: () => {}
}));
vi.mock("../services/system-update", () => ({
  readSystemUpdateStatus: observations.revision, updateFromGitHub: observations.update
}));
vi.mock("../agent-ops", () => ({ agentOpsInstance: async () => undefined, withLocalRuntimeLease: vi.fn() }));

import { registerSystemRoutes, systemAppCatalog } from "./system";

let app: FastifyInstance;
const cozyReady = { status: "ready", running: true, managed: true };
const cozyStopped = { status: "stopped", running: false, managed: false };
const owner = { authorization: "Bearer probe-test-owner" };

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv("APP_MODE", "local");
  vi.stubEnv("SNARKROUTE_LAUNCHER_TOKEN", "probe-test-owner");
  observations.connect.mockImplementation(({ port }: { port: number }) => {
    const socket = Object.assign(new EventEmitter(), { destroy() {}, setTimeout() {} });
    queueMicrotask(() => {
      if (port === systemAppCatalog.find(entry => entry.id === "boojum")?.port) socket.emit("connect");
      else socket.emit("error", new Error("closed test port"));
    });
    return socket;
  });
  observations.cozy.mockResolvedValue(cozyReady);
  observations.stopCozy.mockImplementation(async () => {
    observations.cozy.mockResolvedValue(cozyStopped);
    return cozyStopped;
  });
  app = Fastify();
  await registerSystemRoutes(app);
});

afterEach(async () => {
  await app.close();
  vi.unstubAllEnvs();
});

it("shares a port observation between two cards and app probes between aggregate and individual reads", async () => {
  const [apps, second, cozy] = await Promise.all([
    app.inject("/api/system/apps"),
    app.inject("/api/system/apps"),
    app.inject("/api/system/apps/cozyclay/status")
  ]);

  const studioPort = systemAppCatalog.find(entry => entry.id === "boojum")!.port;
  expect(observations.connect.mock.calls.filter(([target]) => target.port === studioPort)).toHaveLength(1);
  expect(observations.cozy).toHaveBeenCalledOnce();
  expect(apps.statusCode).toBe(200);
  expect(second.json()).toEqual(apps.json());
  expect(apps.json().apps).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "boojum", status: "ready", running: true }),
    expect.objectContaining({ id: "h3", status: "ready", running: true })
  ]));
  expect(cozy.json()).toMatchObject({ ok: true, ...cozyReady });
});

it("refreshes a service probe before serving the first read after its owner mutation", async () => {
  await app.inject("/api/system/apps/cozyclay/status");
  const denied = await app.inject({ method: "POST", url: "/api/system/apps/cozyclay/stop" });
  expect(denied.statusCode).toBe(401);
  expect((await app.inject("/api/system/apps/cozyclay/status")).json()).toMatchObject(cozyReady);
  expect(observations.cozy).toHaveBeenCalledOnce();

  const stopped = await app.inject({ method: "POST", url: "/api/system/apps/cozyclay/stop", headers: owner });
  expect(stopped.json()).toMatchObject({ ok: true, ...cozyStopped });
  expect((await app.inject("/api/system/apps/cozyclay/status")).json()).toMatchObject(cozyStopped);
  expect(observations.cozy).toHaveBeenCalledTimes(2);
});

it("coalesces repository checks and invalidates the snapshot after an update attempt", async () => {
  observations.revision.mockResolvedValueOnce({ commit: "before" }).mockResolvedValue({ commit: "after" });
  observations.update.mockRejectedValue(new Error("injected failure"));
  const [first, second] = await Promise.all([
    app.inject("/api/system/update/status"), app.inject("/api/system/update/status")
  ]);
  expect(first.json()).toEqual({ commit: "before" });
  expect(second.json()).toEqual(first.json());
  expect(observations.revision).toHaveBeenCalledOnce();
  expect((await app.inject({ method: "POST", url: "/api/system/update" })).statusCode).toBe(400);
  expect((await app.inject("/api/system/update/status")).json()).toEqual({ commit: "after" });
});
