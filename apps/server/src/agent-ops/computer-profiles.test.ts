import { describe, expect, it, vi } from "vitest";
import { assessOwnerActivity, type ActivitySample, type AppRule } from "./activity";
import { COMPUTER_PROFILES, computeProfiles, defaultComputerModeState, effectiveComputerMode, type ComputerModeState, type ComputerProfileId } from "./computer-mode";
import { IdleModels, IDLE_BEFORE_RELEASE_MS } from "./idle-models";
import { ResourceDispatcher, type Lease, type ResourceRequest, type Telemetry } from "./resources";

const GiB = 1024, START = Date.parse("2026-12-22T09:00:00Z");
/** The real mode, activity and admission together. Only the meters are written by hand. */
function computer(profile: ComputerProfileId | undefined, options: { usedRam?: number; usedVram?: number; appRules?: Record<string, AppRule>; schedule?: ComputerModeState["schedule"] } = {}) {
  let now = START, load: Partial<ActivitySample> = {};
  const state = defaultComputerModeState(); state.schedule = options.schedule ?? []; state.appRules = options.appRules;
  if (profile) { const { minutes } = computeProfiles(state).find(item => item.id === profile)!.settings; state.manual = { mode: COMPUTER_PROFILES[profile].mode, profileId: profile, by: "owner", setAt: new Date(START).toISOString(), until: minutes ? new Date(START + minutes * 60_000).toISOString() : null }; }
  const telemetry = (): Telemetry => { const ram = options.usedRam ?? 8 * GiB, vram = options.usedVram ?? GiB; return { gpu: { name: "test", totalMiB: 16 * GiB, usedMiB: vram, freeMiB: 16 * GiB - vram, utilizationPercent: 0 }, memory: { totalMiB: 32 * GiB, usedMiB: ram, freeMiB: 32 * GiB - ram }, cpuCount: 16, capturedAt: new Date(now).toISOString() }; };
  const activity = async () => assessOwnerActivity([{ at: new Date(now).toISOString(), ok: true, totalCpuPercent: 5, processes: [], renders: [], ...load }], { ownerApps: state.ownerApps, appRules: state.appRules, ownProcessNames: ["ollama"], heavyLeaseActive: false, now });
  const dispatcher = new ResourceDispatcher({ telemetry: async () => telemetry(), mode: async () => effectiveComputerMode(state, new Date(now)), ownerActivity: activity, now: () => now });
  let n = 0;
  const ask = (more: Partial<ResourceRequest> = {}) => dispatcher.acquire({ holder: `h${++n}`, agentId: "a", purpose: "фон", class: "heavy", origin: "agent", vramMiB: 6 * GiB, ramMiB: 2 * GiB, ...more });
  return { dispatcher, ask, light: () => ask({ class: "light", vramMiB: 0, ramMiB: 256 }), set: (next: Partial<ActivitySample>) => { load = next; }, pass: (minutes: number) => { now += minutes * 60_000; }, mode: () => effectiveComputerMode(state, new Date(now)) };
}
const blender = { processes: [{ pid: 7, name: "blender", gpuPercent: 60, vramMiB: 5000, cpuPercent: 20 }] };
const render = { renders: [{ pid: 9, name: "aerender", detail: "рендер After Effects (aerender)" }] };

describe("the six profiles against the real admission", () => {
  it("«Работаю с графикой»: heavy work waits even beside an idle editor, one light job runs, memory stays for the owner", async () => {
    const pc = computer("graphics"); pc.set(blender);
    expect(await pc.ask()).toMatchObject({ granted: false, waitFor: "window", reason: expect.stringContaining("Работаю с графикой") });
    pc.set({}); expect(await pc.ask()).toMatchObject({ granted: false }); // the profile itself, not the momentary load
    expect(await pc.light()).toMatchObject({ granted: true }); expect(await pc.light()).toMatchObject({ granted: false });
    // The owner's own order is not held by his own profile.
    expect(await pc.ask({ origin: "owner", agentId: "owner" })).toMatchObject({ granted: true });
  });
  it("«Рендер»: neither heavy nor light background work starts beside a running render", async () => {
    const pc = computer("render"); pc.set(render);
    expect(await pc.ask()).toMatchObject({ granted: false }); expect(await pc.light()).toMatchObject({ granted: false, reason: expect.stringContaining("0") });
    expect(pc.dispatcher.list()).toEqual([]);
  });
  it("«Отошёл»: heavy work starts at once and after an hour the computer goes back to its usual rules by itself", async () => {
    const pc = computer("away"), first = await pc.ask(); if (!first.granted) throw new Error(first.reason);
    pc.dispatcher.release(first.lease.id); pc.pass(59); expect(pc.mode().profileId).toBe("away");
    pc.pass(2); expect(pc.mode()).toMatchObject({ mode: "background", source: "default" }); expect(pc.mode().profileId).toBeUndefined();
    // Back at work: the running stage is not cut, the next one waits.
    const second = await pc.ask(); if (!second.granted) throw new Error(second.reason); pc.set(blender);
    expect(await pc.dispatcher.continueLease(second.lease.id)).toMatchObject({ allowed: false, reason: expect.stringContaining("blender") }); expect(pc.dispatcher.get(second.lease.id)?.state).toBe("active");
  });
  it("«Ночь»: lasts eight hours, a render of the owner still comes first, the schedule returns in the morning", async () => {
    const pc = computer("night", { schedule: [{ id: "day", days: [1, 2, 3, 4, 5, 6, 7], from: "10:00", to: "23:00", mode: "owner_busy" }] });
    pc.set(render); expect(await pc.ask()).toMatchObject({ granted: false, waitFor: "window", reason: expect.stringContaining("aerender") });
    pc.set({}); const job = await pc.ask(); expect(job.granted).toBe(true); if (job.granted) pc.dispatcher.release(job.lease.id);
    pc.pass(8 * 60 + 1); expect(pc.mode()).toMatchObject({ source: "schedule", mode: "owner_busy" }); expect(await pc.ask()).toMatchObject({ granted: false });
  });
  it("«Компьютер свободен»: more is allowed, but never two heavy jobs, never beyond the real memory", async () => {
    const pc = computer("free"), first = await pc.ask(); expect(first.granted).toBe(true); expect(await pc.ask()).toMatchObject({ granted: false, reason: expect.stringContaining("Тяжёлый слот занят") });
    for (let i = 0; i < 3; i += 1) expect(await pc.light()).toMatchObject({ granted: true }); expect(await pc.light()).toMatchObject({ granted: false });
    expect(await computer("free", { usedVram: 12 * GiB }).ask()).toMatchObject({ granted: false, reason: expect.stringContaining("VRAM") });
    expect(await computer("free", { usedRam: 27 * GiB }).ask()).toMatchObject({ granted: false, reason: expect.stringContaining("RAM") });
  });
  it("answers for a profile that is not switched on yet and reserves nothing", async () => {
    const pc = computer(undefined), request = { holder: "p", agentId: "a", purpose: "p", class: "heavy" as const, origin: "agent" as const, vramMiB: GiB };
    const other = defaultComputerModeState(); other.manual = { mode: "owner_busy", profileId: "graphics", by: "o", setAt: new Date(START).toISOString() };
    expect(await pc.dispatcher.preview(request, effectiveComputerMode(other, new Date(START)))).toMatchObject({ granted: false }); expect(await pc.dispatcher.preview(request)).toMatchObject({ granted: true }); expect(pc.dispatcher.list()).toEqual([]);
  });
});

describe("rules of single programs", () => {
  const photoshop = { processes: [{ pid: 3, name: "photoshop", gpuPercent: 8, vramMiB: 900, cpuPercent: 6 }], open: ["photoshop"] };
  it("uses the owner's own threshold for one program and the common one for the rest", async () => {
    const usual = computer(undefined); usual.set(photoshop); expect((await usual.ask()).granted).toBe(true);
    const strict = computer(undefined, { appRules: { photoshop: { gpuPercent: 5 } } }); strict.set(photoshop); expect(await strict.ask()).toMatchObject({ granted: false, reason: expect.stringContaining("photoshop активно работает") });
    strict.set({ processes: [{ pid: 7, name: "blender", gpuPercent: 8, vramMiB: 900, cpuPercent: 6 }] }); expect((await strict.ask()).granted).toBe(true);
  });
  it("waits while a chosen program is merely open, even without any load, and goes on when it is closed", async () => {
    const pc = computer(undefined, { appRules: { afterfx: { holdWhenOpen: true } } });
    pc.set({ open: ["afterfx", "blender"] }); expect(await pc.ask()).toMatchObject({ granted: false, reason: expect.stringContaining("afterfx открыт") });
    pc.set({ open: ["blender"] }); expect((await pc.ask()).granted).toBe(true);
  });
});

describe("idle local models give the memory back when the owner starts working", () => {
  function stand(more: { busy?: boolean; claim?: string; leases?: Lease[]; usedAgo?: number; off?: boolean; stuck?: boolean } = {}) {
    let now = START, loaded = ["qwen3:8b"];
    const unload = vi.fn(async () => { if (!more.stuck) loaded = []; }), save = vi.fn(async () => undefined);
    const rows = () => [{ id: "ollama", label: "Ollama", busy: more.busy ?? false, resourceClaim: loaded.length ? more.claim ?? "resident" : "none", residentModelIds: loaded, residentVramMiB: { "qwen3:8b": 5200 } }, { id: "bonsai", label: "Bonsai", busy: false, resourceClaim: "resident", residentModelIds: ["b"] }];
    const models = new IdleModels({ enabled: () => !more.off, runtimes: async () => rows(), unload, loadsOnDemand: id => id === "ollama", leases: () => more.leases ?? [], lastUsedAt: () => more.usedAgo === undefined ? undefined : START - more.usedAgo, ownProcesses: ["ollama"], save, now: () => now });
    const look = (load: Partial<ActivitySample>) => { const samples: ActivitySample[] = [{ at: new Date(now).toISOString(), ok: true, totalCpuPercent: 5, processes: [], renders: [], ...load }]; return models.check(assessOwnerActivity(samples, { ownerApps: ["blender"], ownProcessNames: ["ollama"], heavyLeaseActive: true, now }), samples); };
    return { models, unload, save, look, pass: (minutes: number) => { now += minutes * 60_000; }, load: () => { loaded = ["qwen3:8b"]; } };
  }
  it("unloads once, confirms by a second look, writes it down, and leaves a runtime with a manual start alone", async () => {
    const s = stand(); expect(await s.look({})).toEqual([]);
    expect(await s.look(blender)).toEqual([expect.objectContaining({ runtimeId: "ollama", models: ["qwen3:8b"], vramMiB: 5200, why: "blender", confirmed: true })]);
    expect(s.unload.mock.calls).toEqual([["ollama"]]); expect(s.save).toHaveBeenCalledTimes(1); expect(s.models.releases()).toHaveLength(1);
    // Loaded again by a request: not a tug-of-war every minute.
    s.load(); s.pass(2); expect(await s.look(blender)).toEqual([]); s.pass(10); expect(await s.look(blender)).toHaveLength(1);
  });
  it("touches nothing that works, is reserved, was just used, or when the owner switched it off", async () => {
    for (const more of [{ busy: true }, { claim: "active" }, { leases: [{ runtimeId: "ollama" } as Lease] }, { usedAgo: IDLE_BEFORE_RELEASE_MS - 1000 }, { off: true }]) { const s = stand(more); expect(await s.look(blender), JSON.stringify(more)).toEqual([]); expect(s.unload).not.toHaveBeenCalled(); }
    // Somebody outside the Workshop is talking to Ollama: its process loads the GPU.
    const s = stand(); expect(await s.look({ processes: [...blender.processes, { pid: 4, name: "ollama", gpuPercent: 70, vramMiB: 5200, cpuPercent: 3 }] })).toEqual([]);
    // An unknown load and a game that is not on the owner's list are no reason either.
    expect(await stand().look({ ok: false })).toEqual([]); expect(await stand().look({ processes: [{ pid: 5, name: "game", gpuPercent: 90, vramMiB: 9000, cpuPercent: 10 }] })).toEqual([]);
  });
  it("says honestly that a model stayed in memory", async () => { expect(await stand({ stuck: true }).look(render)).toEqual([expect.objectContaining({ confirmed: false, error: "Модель ещё в памяти.", why: "aerender" })]); });
});
