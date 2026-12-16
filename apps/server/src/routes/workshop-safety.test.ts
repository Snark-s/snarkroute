import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAgentOps, type AgentOps } from "../agent-ops";
import { ActivityMonitor } from "../agent-ops/activity";
import { OwnerLoginCodes, registerAgentOpsRoutes } from "./agent-ops";

describe("Workshop resource settings and performance evidence", () => {
  const app = Fastify();
  let root: string, ops: AgentOps, owner: Record<string, string>;
  const call = (method: "GET" | "PUT" | "POST", path: string, payload?: Record<string, unknown>, headers = owner) =>
    app.inject({ method, url: "/api/agent-ops/" + path, headers: { ...headers }, ...(payload ? { payload } : {}) });
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "workshop-safety-"));
    ops = await createAgentOps({ directory: root, workspaceRoots: [root], adapters: [], automaticTaskProcessing: false,
      activity: new ActivityMonitor(async () => ({ at: new Date().toISOString(), ok: true, totalCpuPercent: 1, processes: [], renders: [] }), 60_000) });
    const codes = new OwnerLoginCodes();
    registerAgentOpsRoutes(app, { ops: Promise.resolve(ops), codes, performanceProjects: async () =>
      ({ projects: [{ id: "demo", path: join(root, "moved"), title: "Книга" }] }) });
    await app.ready();
    owner = { "x-snarkroute-owner-session": (await call("POST", "owner-session", { code: codes.issue() }, {})).json().session };
  });
  afterAll(async () => {
    await app.close();
    ops?.close();
    await ops?.tasks.drain();
    await ops?.store.flush();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  function failFirstModeWrite() {
    const save = ops.store.writeState.bind(ops.store);
    let fail = true;
    return vi.spyOn(ops.store, "writeState").mockImplementation((key, value) => {
      if (key === "computer-mode" && fail) {
        fail = false;
        return Promise.reject(new Error("disk full"));
      }
      return save(key, value);
    });
  }
  it("never publishes a failed mode change or includes it in the next successful write", async () => {
    const before = structuredClone(ops.modeState());
    const write = failFirstModeWrite();
    try {
      const [failed, saved] = await Promise.allSettled([
        ops.applyComputerProfile(ops.registry.owner("test"), "free"),
        ops.setWatchedApps(ops.registry.owner("test"), ["paint"]),
      ]);
      expect(failed.status).toBe("rejected");
      expect(saved.status).toBe("fulfilled");
      expect(ops.modeState().manual).toEqual(before.manual);
      expect(await ops.store.readState("computer-mode", {})).toEqual({ ...before, ownerApps: ["paint"], ownerAppsCustomized: true });
    } finally { write.mockRestore(); }
  });
  it("validates settings and applies a single durable snapshot, keeping the previous mode on failure", async () => {
    const path = "mode/profiles/render/apply";
    expect((await call("POST", path, {}, {})).statusCode).toBe(401);
    expect((await call("PUT", "mode/watched-apps", { apps: [".exe"] })).statusCode).toBe(400);
    expect((await call("POST", path, { settings: { minutes: -1 } })).statusCode).toBe(400);
    const settings = { minutes: 12, reserveRamMiB: 3456, reserveVramMiB: 1111, maxLight: 0 };
    const before = structuredClone(ops.modeState());
    const write = failFirstModeWrite();
    try {
      expect((await call("POST", path, { settings })).statusCode).toBeGreaterThanOrEqual(400);
      expect(ops.modeState()).toEqual(before);
      const result = await call("POST", path, { settings });
      expect(result.json().mode).toMatchObject({ profileId: "render", mode: "owner_busy", limits: { reserveRamMiB: 3456, maxLight: 0 } });
      expect(write.mock.calls.filter(([k]) => k === "computer-mode")).toHaveLength(2);
    } finally { write.mockRestore(); }
  });
  it("separates damaged event history from a measured zero and uses stable project IDs", async () => {
    const { task } = await ops.tasks.submit(ops.registry.owner("fixture"), { goal: "Макет", dispatch: "manual" });
    const at = new Date().toISOString();
    Object.assign(task, { state: "verified", finishedAt: at });
    task.spec.projectId = "demo";
    const history = vi.spyOn(ops.tasks, "eventHistory").mockResolvedValue({ events: [
      { type: "submitted", at, message: "" }, { type: "done", at, message: "", data: { state: "verified" } },
    ], eventIssues: { invalid: 1 } });
    try {
      const { report } = (await call("GET", "workshop-performance?period=day")).json();
      expect(report.byProject[0].key).toBe("Книга");
      expect(report.coverage).toMatchObject({ damagedJournals: 1, projectsUnavailable: false });
      expect(report.overall.ownerWaitSamples).toBe(0);
      expect(report.overall.averageOwnerWaitMinutes).toBeUndefined();
    } finally { history.mockRestore(); }
  });
});
