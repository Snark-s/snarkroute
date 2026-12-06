import { afterEach, describe, expect, it } from "vitest";
import { autonomousApps, isAutonomousAppId, readAutonomousAppStatus, setAutonomousAppDeps, startAutonomousApp, stopAutonomousApp } from "./autonomous-apps";

function fakeWorld(initial: { open?: boolean; health?: Record<string, unknown> | null } = {}) {
  const world = { open: initial.open ?? false, health: initial.health ?? null as Record<string, unknown> | null, spawned: 0, shutdowns: 0, clock: 0 };
  setAutonomousAppDeps({
    installed: () => true,
    portOpen: async () => world.open,
    fetchJson: async (url, init) => {
      if (url.endsWith("/api/system/shutdown") && init?.method === "POST") { world.shutdowns += 1; world.open = false; return { ok: true, body: { ok: true } }; }
      if (!world.health) throw new Error("no health");
      return { ok: true, body: world.health };
    },
    spawnLauncher: () => { world.spawned += 1; world.open = true; world.health = { ok: true, service: "tove", state: "ready", mode: "run", pid: 42 }; },
    now: () => world.clock,
    wait: async (ms) => { world.clock += ms; }
  });
  return world;
}

afterEach(() => setAutonomousAppDeps(null));

describe("autonomous apps (Tove/Factory) in the Мастерская", () => {
  it("reports stopped when the port is closed", async () => {
    fakeWorld();
    expect((await readAutonomousAppStatus("tove")).state).toBe("stopped");
  });

  it("uses the app's own health state, not just an open port", async () => {
    fakeWorld({ open: true, health: { ok: true, service: "tove", state: "paused_gpu", mode: "pause_gpu", current: null } });
    const status = await readAutonomousAppStatus("tove");
    expect(status).toMatchObject({ state: "paused_gpu", running: true, mode: "pause_gpu" });
  });

  it("does not treat a foreign process on the port as the app", async () => {
    fakeWorld({ open: true, health: { ok: true, service: "something-else" } });
    expect((await readAutonomousAppStatus("factory")).state).toBe("unavailable");
    await expect(stopAutonomousApp("factory")).rejects.toThrow();
  });

  it("never starts a second instance on repeated or concurrent starts", async () => {
    const world = fakeWorld();
    const [a, b] = await Promise.all([startAutonomousApp("tove"), startAutonomousApp("tove")]);
    expect(a.state).toBe("ready");
    expect(b.state).toBe("ready");
    await startAutonomousApp("tove");
    expect(world.spawned).toBe(1);
  });

  it("stops through the app's own shutdown endpoint", async () => {
    const world = fakeWorld({ open: true, health: { ok: true, service: "tove", state: "working" } });
    const status = await stopAutonomousApp("tove");
    expect(world.shutdowns).toBe(1);
    expect(status.state).toBe("stopped");
  });

  it("reports unavailable when the application is not installed", async () => {
    fakeWorld();
    setAutonomousAppDeps({ installed: () => false });
    expect((await readAutonomousAppStatus("factory")).state).toBe("unavailable");
  });

  it("recognizes Buzha's UI readiness without claiming automation", async () => {
    fakeWorld({ open: true, health: { service: "buzha", ok: true, apiVersion: 1, state: "ready", automation: false } });
    expect(await readAutonomousAppStatus("buzha")).toMatchObject({ state: "ready", running: true, automation: false });
  });

  it("never reports a foreign listener or an invalid Buzha health as running", async () => {
    for (const health of [
      { service: "foreign", ok: true },
      { service: "buzha", ok: false, apiVersion: 1, state: "ready", automation: false },
      { service: "buzha", ok: true, apiVersion: 2, state: "ready", automation: false }
    ]) {
      const world = fakeWorld({ open: true, health });
      expect(await readAutonomousAppStatus("buzha")).toMatchObject({ state: "unavailable", running: false });
      await expect(stopAutonomousApp("buzha")).rejects.toThrow();
      await expect(startAutonomousApp("buzha")).rejects.toThrow();
      expect(world.shutdowns).toBe(0);
      expect(world.spawned).toBe(0);
    }
  });

  it("uses Buzha's session credential to stop only its own server", async () => {
    fakeWorld({ open: true, health: { service: "buzha", ok: true, apiVersion: 1, state: "ready", automation: false } });
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let open = true;
    setAutonomousAppDeps({ installed: () => true, portOpen: async () => open, fetchJson: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/api/session")) return { ok: true, body: { token: "own-session" } };
      if (init?.method === "POST") { open = false; return { ok: true, body: { ok: true } }; }
      return { ok: true, body: { service: "buzha", ok: true, apiVersion: 1, state: "ready", automation: false } };
    } });
    expect(await stopAutonomousApp("buzha")).toMatchObject({ state: "stopped", running: false });
    expect(calls.find(call => call.init?.method === "POST")?.init?.headers).toMatchObject({ "X-Buzha-Token": "own-session" });
  });
});

describe("Dance2Music as an autonomous app", () => {
  function dance2musicWorld(readyAfterMs: number) {
    const world = { open: false, clock: 0, spawnedWith: [] as Array<string | undefined>, shutdowns: 0 };
    setAutonomousAppDeps({
      installed: () => true,
      portOpen: async () => world.open,
      fetchJson: async (url, init) => {
        if (url.endsWith("/api/system/shutdown") && init?.method === "POST") { world.shutdowns += 1; world.open = false; return { ok: true, body: { ok: true, state: "stopping" } }; }
        // the port answers at once; torch finishes loading later ("starting" until then)
        return { ok: true, body: { ok: true, service: "dance2music", apiVersion: 1, pid: 7,
          state: world.clock >= readyAfterMs ? "ready" : "starting", mode: "snarkroute", current: null } };
      },
      spawnLauncher: (definition) => { world.spawnedWith.push(definition.python); world.open = true; },
      now: () => world.clock,
      wait: async (ms) => { world.clock += ms; }
    });
    return world;
  }

  it("is a registered autonomous app with its own interpreter and port from the registry", () => {
    expect(isAutonomousAppId("dance2music")).toBe(true);
    expect(autonomousApps.dance2music).toMatchObject({ service: "dance2music", module: "d2m", port: 8797 });
    expect(autonomousApps.dance2music.python?.replace(/\\/g, "/")).toBe(".venv/Scripts/python.exe");
  });

  it("waits through a cold torch import longer than the default 45 s", async () => {
    const world = dance2musicWorld(90_000);
    expect(await startAutonomousApp("dance2music")).toMatchObject({ state: "ready", running: true, mode: "snarkroute" });
    expect(world.spawnedWith).toEqual([autonomousApps.dance2music.python]);
  });

  it("shows queued GPU work waiting for a dispatcher lease as paused_gpu, not as an error", async () => {
    fakeWorld({ open: true, health: { ok: true, service: "dance2music", apiVersion: 1, state: "paused_gpu",
      current: { kind: "extract", title: "Признаки музыки (MERT): ждёт ресурсов" } } });
    expect(await readAutonomousAppStatus("dance2music")).toMatchObject({ state: "paused_gpu", running: true,
      current: { kind: "extract" } });
  });

  it("stops through its own shutdown endpoint", async () => {
    const world = dance2musicWorld(0);
    world.open = true;
    expect(await stopAutonomousApp("dance2music")).toMatchObject({ state: "stopped", running: false });
    expect(world.shutdowns).toBe(1);
  });
});
