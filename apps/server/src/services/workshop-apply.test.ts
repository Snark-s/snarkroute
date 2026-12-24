import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DRAIN_LIMIT_MS, orderSteps, WorkshopApply, workshopJournal, type ApplyDeps } from "./workshop-apply";
import type { ComponentVersion } from "./workshop-components";

const hash = (letter: string) => letter.repeat(64), rev = (letter: string) => letter.repeat(40);
let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "workshop-apply-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

/** A Workshop where everything is out of date; each fake action brings only its own part up to date. */
function stand(patch: Partial<ApplyDeps> = {}) {
  let clock = Date.parse("2026-12-22T10:00:00Z");
  const world = { packages: "warning", frontend: "warning", server: "warning", launched: hash("a"), disk: hash("b"), working: [] as Array<{ id: string; title: string }>, all: ["t-1", "t-2"], held: false, bridgeStarted: clock - 3600_000, bridgeStale: true };
  const log: string[] = [];
  const component = (id: string, extra: Partial<ComponentVersion>): ComponentVersion => ({ id, label: id, installed: true, process: "running", restart: "no", ...extra });
  const deps: ApplyDeps = {
    dir, now: () => clock, wait: async ms => { clock += ms; log.push("wait"); },
    own: async () => ({ server: { state: world.server, branch: "main" }, frontend: { state: world.frontend, build: world.frontend === "ok" ? "new-build" : "old-build" }, packages: { state: world.packages, stale: world.packages === "ok" ? [] : ["kie"], checked: 3 } }) as never,
    components: async () => ({ components: [component("snarkroute", { restart: "needed" }), component("snarkbridge", { label: "SnarkBridge", startedAt: new Date(world.bridgeStarted).toISOString(), restart: world.bridgeStale ? "needed" : "no", reason: "После запуска изменились файлы программы: 1", revision: "0123456789ab", api: { state: "ok", expected: 1 } }),
      component("personacore", { label: "PersonaCore", restart: "needed" }), component("forma", { process: "not_found" })] }),
    source: async () => ({ revision: rev("b"), dirty: false, sourceHash: world.disk }), launched: () => ({ revision: world.launched === hash("b") ? rev("b") : rev("a"), dirty: false, sourceHash: world.launched }),
    tasks: () => ({ all: world.all, working: world.working }), hold: on => { world.held = on; log.push(on ? "hold" : "release"); },
    build: async step => { log.push(step); if (step === "packages") world.packages = "ok"; if (step === "interface") world.frontend = "ok"; },
    restart: { snarkbridge: async () => { log.push("snarkbridge"); clock += 1000; world.bridgeStarted = clock; world.bridgeStale = false; } },
    restartServer: async () => { log.push("server"); }, ...patch,
  };
  return { deps, world, log, apply: new WorkshopApply(deps), successor: (more: Partial<ApplyDeps> = {}) => new WorkshopApply({ ...deps, ...more }), tick: (ms: number) => { clock += ms; } };
}
const saved = async () => JSON.parse(await readFile(join(dir, "apply.json"), "utf8"));

describe("the plan of «Применить изменения»", () => {
  it("lists only what is out of date, in the order of dependencies, and names what the owner must do himself", async () => {
    const { apply, log } = stand();
    const plan = await apply.plan();
    expect(plan.steps.map(step => step.id)).toEqual(["packages", "typecheck", "drain", "interface", "snarkbridge", "server"]);
    expect(plan.manual).toEqual([expect.objectContaining({ id: "personacore", reason: expect.stringContaining("закрой и открой") })]);
    expect(plan.notes.join()).toContain("на минуту потеряют связь");
    expect(log).toEqual([]);
  });

  it("puts the server last whatever the input order", () => {
    expect(orderSteps(["server", "tove", "interface", "snarkbridge", "drain", "typecheck", "packages"])).toEqual(["packages", "typecheck", "drain", "interface", "snarkbridge", "tove", "server"]);
    expect(orderSteps(["server", "interface"])).toEqual(["interface", "server"]);
  });

  it("does not wait for work or touch the server when only the page is old, and refuses an empty run", async () => {
    const { apply, world, log } = stand();
    Object.assign(world, { packages: "ok", server: "ok", bridgeStale: false });
    expect((await apply.plan()).steps.map(step => step.id)).toEqual(["interface"]);
    await apply.start(); await apply.settle();
    expect(await apply.latest()).toMatchObject({ state: "done" });
    expect(log.filter(item => item !== "release")).toEqual(["interface"]);
    await expect(apply.start()).rejects.toMatchObject({ code: "NOTHING_TO_APPLY" });
  });

  it("D-36: an automatic run touches SnarkRoute only and tells the restart who asked", async () => {
    const restartServer = vi.fn(async () => { log.push("server"); }), { apply, log } = stand({ restartServer });
    expect((await apply.plan()).steps.map(step => step.id)).toContain("snarkbridge");
    await apply.start({ only: ["packages", "typecheck", "drain", "interface", "server"], by: "auto" });
    await vi.waitFor(() => expect(restartServer).toHaveBeenCalledWith(expect.objectContaining({ by: "auto" })));
    expect(log).not.toContain("snarkbridge"); await apply.settle();
  });

  it("says when something could not be read, when edits are uncommitted and when the backup is old", async () => {
    const { deps } = stand({ backup: async () => ({ state: "warning", verifiedAt: "2026-12-01T00:00:00Z" }) });
    const own = deps.own;
    const plan = await new WorkshopApply({ ...deps, own: async () => { const value = await own(); return { ...value, server: { state: "unknown", dirty: true, branch: "feature" } } as never; } }).plan();
    expect(plan.notes.join(" ")).toMatch(/Состояние сервера определить не удалось.*незакоммиченные.*feature.*старше недели/s);
  });
});

describe("applying", () => {
  it("runs every step, checks each, hands over to the new server and is finished by it", async () => {
    const { apply, world, log, successor } = stand({ restartServer: async () => { log.push("server"); await new Promise(() => undefined); } });
    await apply.start();
    await expect(apply.start()).rejects.toMatchObject({ code: "APPLY_RUNNING" });
    while ((await apply.latest())?.state !== "restarting") await new Promise(done => setTimeout(done, 5));
    while (!log.includes("server")) await new Promise(done => setTimeout(done, 5));
    expect(log.filter(item => item !== "wait")).toEqual(["packages", "typecheck", "hold", "interface", "snarkbridge", "server"]);
    expect(world.held).toBe(true);
    expect((await saved()).expected).toEqual({ sourceHash: hash("b"), revision: rev("b"), frontendBuild: "new-build" });
    world.launched = hash("b"); world.server = "ok";
    const next = successor();
    expect(await next.resume()).toMatchObject({ state: "done" });
    const done = await next.latest();
    expect(done!.steps.every(step => step.state === "done")).toBe(true);
    expect(done!.steps.find(step => step.id === "snarkbridge")!.detail).toMatch(/запущено .*Git 01234567.*отвечает/);
    expect(done!.steps.at(-1)!.detail).toBe("работает bbbbbbbb, поручения на месте: 2");
    const events = (await readFile(join(dir, "apply.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line).event);
    expect([events[0], events.at(-2), events.at(-1)]).toEqual(["started", "restarting", "done"]);
  });

  it.each([
    ["another version started", (world: ReturnType<typeof stand>["world"]) => { world.launched = hash("c"); }, "не та версия"],
    ["the page does not match", (world: ReturnType<typeof stand>["world"]) => { world.launched = hash("b"); world.frontend = "warning"; }, "интерфейс не соответствует"],
    ["a task is gone", (world: ReturnType<typeof stand>["world"]) => { world.launched = hash("b"); world.all = ["t-1"]; }, "не прочитаны поручения: t-2"],
  ])("the new server refuses to call it done when %s", async (_name, change, reason) => {
    let handedOver = () => {};
    const called = new Promise<void>(done => { handedOver = done; }), { apply, world, successor } = stand({ restartServer: () => { handedOver(); return new Promise(() => undefined); } });
    await apply.start();
    await called;
    change(world);
    expect(await successor().resume()).toMatchObject({ state: "failed", reason: expect.stringContaining(reason) });
  });

  it("stops at the first failure: nothing after it is touched and the queue is free again", async () => {
    const { apply, world, log } = stand({ build: async step => { log.push(step); if (step === "packages") world.packages = "ok"; if (step === "typecheck") throw new Error("src/a.ts(1,1): error TS2304"); } });
    await apply.start(); await apply.settle();
    expect(await apply.latest()).toMatchObject({ state: "failed", reason: expect.stringContaining("TS2304") });
    expect((await apply.latest())!.steps.map(step => step.state)).toEqual(["done", "failed", "pending", "pending", "pending", "pending"]);
    expect(log).toEqual(["packages", "typecheck", "release"]);
    expect(world.held).toBe(false);
  });

  it("does not believe a build or a restart that changed nothing", async () => {
    const lazy = stand({ build: async () => undefined });
    await lazy.apply.start(); await lazy.apply.settle();
    expect((await lazy.apply.latest())!.reason).toContain("всё ещё старше исходников: kie");
    await rm(join(dir, "apply.json"));
    const dead = stand({ restart: { snarkbridge: async () => undefined } });
    await dead.apply.start(); await dead.apply.settle();
    expect(await dead.apply.latest()).toMatchObject({ state: "failed", reason: "Программа запущена, но не подтвердила новую версию" });
    expect(dead.log).not.toContain("server");
  });

  it("lets running work finish, starts nothing new meanwhile and gives up after an hour", async () => {
    const calm = stand();
    calm.world.working = [{ id: "t-1", title: "Отчёт" }];
    let polls = 0;
    const wait = calm.deps.wait!;
    calm.deps.wait = async ms => { await wait(ms); if (calm.log.at(-2) === "hold" || polls) { expect(calm.world.held).toBe(true); if (++polls === 3) calm.world.working = []; } };
    await calm.apply.start(); await calm.apply.settle();
    expect(calm.log.indexOf("interface")).toBeGreaterThan(calm.log.indexOf("hold"));
    await rm(join(dir, "apply.json"));
    const stuck = stand();
    stuck.world.working = [{ id: "t-1", title: "Долгий рендер" }];
    await stuck.apply.start(); await stuck.apply.settle();
    expect(await stuck.apply.latest()).toMatchObject({ state: "failed", reason: expect.stringContaining("Долгий рендер") });
    expect(stuck.world.held).toBe(false);
    expect(stuck.log).not.toContain("server");
    expect(stuck.log.filter(item => item === "wait").length).toBe(DRAIN_LIMIT_MS / 3000);
  });

  it("can be stopped while it waits; the queue goes on", async () => {
    const kit = stand();
    kit.world.working = [{ id: "t-1", title: "Отчёт" }];
    const wait = kit.deps.wait!;
    kit.deps.wait = async ms => { await wait(ms); if (kit.world.held) await kit.apply.cancel().catch(() => undefined); };
    await kit.apply.start(); await kit.apply.settle();
    expect(await kit.apply.latest()).toMatchObject({ state: "cancelled" });
    expect(kit.world.held).toBe(false);
    expect(kit.log).not.toContain("interface");
    await expect(kit.apply.cancel()).rejects.toMatchObject({ code: "NOT_CANCELLABLE" });
  });

  it("reports a launcher that did not restart the server, and a run cut by a crash", async () => {
    const kit = stand();
    await kit.apply.start(); await kit.apply.settle();
    expect(await kit.apply.latest()).toMatchObject({ state: "failed", reason: expect.stringContaining("Лаунчер не перезапустил") });
    const run = await saved();
    await writeFile(join(dir, "apply.json"), JSON.stringify({ ...run, state: "running", steps: [{ id: "interface", label: "x", state: "running" }] }));
    const after = kit.successor();
    expect(await after.resume()).toMatchObject({ state: "failed", reason: expect.stringContaining("Прервано"), steps: [{ state: "failed" }] });
    expect(await kit.successor().resume()).toMatchObject({ state: "failed" });
  });
});

describe("the common journal", () => {
  it("joins the four files by time, skips damaged lines and survives a missing file", async () => {
    const files = { apply: join(dir, "a"), rollback: join(dir, "b"), restarts: join(dir, "c"), tickets: join(dir, "d") };
    await writeFile(files.apply, '{"at":"2026-12-22T10:00:00Z","event":"done"}\n{broken\n');
    await writeFile(files.rollback, '{"at":"2026-12-22T09:00:00Z","event":"failed","to":"abcdef0123","error":"не собралось"}\n');
    await writeFile(files.restarts, '{"at":"2026-12-22T11:00:00Z","service":"snarkroute","outcome":"refused","reason":"проверка","detail":"рано"}\n');
    expect(await workshopJournal(files)).toEqual([
      { at: "2026-12-22T11:00:00Z", source: "restart", text: "SnarkRoute: в перезапуске отказано · проверка · рано", ok: false },
      { at: "2026-12-22T10:00:00Z", source: "apply", text: "Применение закончено", ok: true },
      { at: "2026-12-22T09:00:00Z", source: "rollback", text: "Откат остановлен · к abcdef01 · не собралось", ok: false },
    ]);
    expect(await workshopJournal(files, 1)).toHaveLength(1);
  });
});
