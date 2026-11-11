import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const sd = vi.hoisted(() => ({ read: vi.fn(), ready: vi.fn(), start: vi.fn(), lease: vi.fn(), snapshot: vi.fn() }));
vi.mock("../services/stable-diffusion-local", async original => ({
  ...await original<typeof import("../services/stable-diffusion-local")>(),
  readStableDiffusionStatus: sd.read, ensureStableDiffusionOnline: sd.ready
}));
vi.mock("../services/local-runtime-supervisor", async original => ({
  ...await original<typeof import("../services/local-runtime-supervisor")>(),
  startLocalRuntime: sd.start, readLocalRuntimeSnapshot: sd.snapshot
}));
vi.mock("../agent-ops", () => ({ agentOpsInstance: async () => undefined, withLocalRuntimeLease: sd.lease }));
vi.mock("../services/service-logs", async original => ({
  ...await original<typeof import("../services/service-logs")>(), startServiceLogMaintenance: () => {}
}));
import { registerSystemRoutes } from "./system";

let app: FastifyInstance;
beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv("APP_MODE", "local");
  vi.stubEnv("SNARKROUTE_LAUNCHER_TOKEN", "sd-tile-test-owner");
  sd.read.mockResolvedValue({ online: false, state: "stopped" });
  sd.ready.mockResolvedValue({ online: true, state: "ready" });
  sd.snapshot.mockResolvedValue({ runtimes: [] });
  sd.lease.mockImplementation(async (_id, _model, run) => run());
  app = Fastify();
  await registerSystemRoutes(app);
});
afterEach(async () => { await app.close(); vi.unstubAllEnvs(); });
const open = () => app.inject({ method: "POST", url: "/api/system/apps/stable_diffusion/open", headers: { authorization: "Bearer sd-tile-test-owner" } });

it("holds the runtime lease until WebUI and its extensions finish startup", async () => {
  let finish!: () => void;
  sd.ready.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  let responded = false;
  const result = open().then(value => { responded = true; return value; });
  await vi.waitFor(() => expect(sd.ready).toHaveBeenCalledOnce());
  expect(responded).toBe(false);
  expect(sd.start).toHaveBeenCalledWith("stable_diffusion");
  expect(sd.lease).toHaveBeenCalledWith("stable_diffusion", undefined, expect.any(Function));
  finish();
  const response = await result;
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ ok: true, started: true, status: "ready" });
});

it("opens an already ready WebUI without starting or reserving it again", async () => {
  sd.read.mockResolvedValue({ online: true, state: "ready" });
  expect((await open()).json()).toMatchObject({ started: false, status: "ready" });
  expect(sd.start).not.toHaveBeenCalled();
  expect(sd.lease).not.toHaveBeenCalled();
});

it("returns a resource refusal without starting SD", async () => {
  sd.lease.mockRejectedValue(new Error("RAM reserve unavailable"));
  const response = await open();
  expect(response.statusCode).toBe(503);
  expect(response.json()).toMatchObject({ ok: false, error: "RAM reserve unavailable" });
  expect(sd.start).not.toHaveBeenCalled();
});

it("reports startup failure instead of returning a ready URL", async () => {
  sd.ready.mockRejectedValue(new Error("WebUI exited before readiness"));
  const response = await open();
  expect(response.statusCode).toBe(503);
  expect(response.json()).toMatchObject({ ok: false, error: "WebUI exited before readiness" });
});

it("keeps the existing owner authorization on the launch tile", async () => {
  const response = await app.inject({ method: "POST", url: "/api/system/apps/stable_diffusion/open" });
  expect(response.statusCode).toBe(401);
  expect(sd.start).not.toHaveBeenCalled();
});
