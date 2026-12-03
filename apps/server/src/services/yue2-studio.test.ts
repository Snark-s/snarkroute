import { describe, expect, it } from "vitest";
import { openYue2Studio, readYue2StudioStatus, type Yue2StudioDeps } from "./yue2-studio";

const studioHealth = { status: "ok", runtime: "native", service_executable: "Y:\\Приложения\\YuE2-Studio\\YuE2-Studio.exe", settings_error: null, music_engine: { reachable: false } };

function deps(over: Partial<Yue2StudioDeps> & { healthAfterLaunch?: unknown } = {}) {
  let launched = 0;
  let health: unknown = undefined;
  const d: Yue2StudioDeps = {
    home: () => "Y:\\Приложения\\YuE2-Studio",
    url: () => "http://127.0.0.1:8791",
    exists: () => true,
    fetchHealth: async () => health as never,
    launch: async () => { launched++; health = over.healthAfterLaunch ?? studioHealth; },
    delay: async () => {},
    ...over
  };
  return { d, launched: () => launched, setHealth: (value: unknown) => { health = value; } };
}

describe("YuE2 Studio tile", () => {
  it("reports a running Studio by its own executable", async () => {
    const { d, setHealth } = deps();
    setHealth(studioHealth);
    expect(await readYue2StudioStatus(d)).toMatchObject({ installed: true, running: true, status: "ready", engineReachable: false });
  });

  it("does not mistake another program on the port for the Studio", async () => {
    const { d, setHealth } = deps();
    setHealth({ status: "ok", service: "YuE2" });
    const state = await readYue2StudioStatus(d);
    expect(state).toMatchObject({ running: false, status: "error" });
    await expect(openYue2Studio(d)).rejects.toThrow(/занят/);
  });

  it("starts the exe once and waits for its health", async () => {
    const { d, launched } = deps();
    expect(await openYue2Studio(d)).toMatchObject({ running: true, started: true });
    expect(launched()).toBe(1);
  });

  it("leaves a running Studio alone", async () => {
    const { d, launched, setHealth } = deps();
    setHealth(studioHealth);
    expect(await openYue2Studio(d)).toMatchObject({ started: false });
    expect(launched()).toBe(0);
  });

  it("says so when the Studio is not installed", async () => {
    const { d } = deps({ exists: () => false });
    expect(await readYue2StudioStatus(d)).toMatchObject({ installed: false, status: "unavailable" });
    await expect(openYue2Studio(d)).rejects.toThrow(/не установлена/);
  });
});
