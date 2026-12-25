import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentOpsStore } from "./store";
import { WorkshopScheduler, cadenceLabel, nextDue } from "./schedules";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });

async function fixture(mode: "free" | "owner_busy" = "free") {
  const dir = await mkdtemp(join(tmpdir(), "schedules-")); dirs.push(dir);
  let now = Date.parse("2026-11-10T08:00:00Z"), current = mode;
  const store = new AgentOpsStore(dir);
  const make = () => new WorkshopScheduler({ store, now: () => now, mode: async () => ({ mode: current, limits: { heavy: current !== "owner_busy" } }) });
  return { store, make, advance: (ms: number) => { now += ms; }, setMode: (m: typeof current) => { current = m; }, now: () => now };
}

describe("E1: one Workshop clock", () => {
  it("computes Moscow daily times and intervals", () => {
    const at = Date.parse("2026-11-10T05:30:00Z"); // 08:30 MSK
    expect(new Date(nextDue({ dailyAt: "09:00" }, at)).toISOString()).toBe("2026-11-10T06:00:00.000Z");
    expect(new Date(nextDue({ dailyAt: "08:00" }, at)).toISOString()).toBe("2026-11-11T05:00:00.000Z");
    expect(nextDue({ everyMs: 60_000 }, at)).toBe(at + 60_000);
  });

  it("computes a weekly time by the Moscow weekday", () => {
    const sunday = { dailyAt: "12:10", weekday: 7 };
    expect(new Date(nextDue(sunday, Date.parse("2026-12-25T12:00:00Z"))).toISOString()).toBe("2026-12-27T09:10:00.000Z");
    expect(new Date(nextDue(sunday, Date.parse("2026-12-27T09:10:00Z"))).toISOString()).toBe("2027-01-03T09:10:00.000Z");
    // 00:30 MSK on Monday is still Sunday in UTC
    expect(new Date(nextDue({ dailyAt: "00:30", weekday: 1 }, Date.parse("2026-12-25T12:00:00Z"))).toISOString()).toBe("2026-12-27T21:30:00.000Z");
    expect(cadenceLabel(sunday)).toBe("по воскресеньям в 12:10 МСК");
  });

  it("refuses a weekday outside 1–7", async () => {
    const scheduler = (await fixture()).make();
    expect(() => scheduler.register({ id: "w", title: "w", owner: "owner", cadence: { dailyAt: "12:10", weekday: 0 }, class: "light", run: async () => {} })).toThrow(/weekday/);
  });

  it("runs a due job once per cadence, never overlapping itself, and refuses a second clock for the same job", async () => {
    const f = await fixture(), scheduler = f.make();
    let runs = 0, release!: () => void;
    scheduler.register({ id: "poll", title: "poll", owner: "app:buzha", cadence: { everyMs: 60_000 }, class: "light", run: () => { runs++; return new Promise<void>(r => { release = r; }); } });
    expect(() => scheduler.register({ id: "poll", title: "dup", owner: "x", cadence: { everyMs: 1000 }, class: "light", run: async () => {} })).toThrow(/второй источник/);
    await scheduler.tick(); await scheduler.tick();
    expect(runs).toBe(1);
    release(); await scheduler.drain();
    await scheduler.tick(); expect(runs).toBe(1); // not due yet
    f.advance(60_000); await scheduler.tick(); expect(runs).toBe(2); release(); await scheduler.drain();
    const job = scheduler.list().jobs[0];
    expect(job).toMatchObject({ runs: 2, lastOk: true, cadence: "каждые 1 мин" });
  });

  it("persists the next due time across a restart: no repeat, no loss", async () => {
    const f = await fixture();
    let runs = 0;
    const job = { id: "digest", title: "digest", owner: "app:secretary", cadence: { dailyAt: "09:00" }, class: "light" as const, run: async () => { runs++; } };
    const one = f.make(); one.register(job); await one.tick(); await one.drain(); expect(runs).toBe(1);
    await f.store.flush();
    const two = f.make(); two.register(job); await two.tick(); await two.drain(); expect(runs).toBe(1);
    f.advance(24 * 60 * 60_000); await two.tick(); await two.drain(); expect(runs).toBe(2);
  });

  it("keeps heavy work off while the owner needs the computer, records failures and paused jobs", async () => {
    const f = await fixture("owner_busy"), scheduler = f.make();
    let heavy = 0;
    scheduler.register({ id: "heavy", title: "heavy", owner: "system", cadence: { everyMs: 1000 }, class: "heavy", run: async () => { heavy++; } });
    scheduler.register({ id: "broken", title: "broken", owner: "system", cadence: { everyMs: 1000 }, class: "light", run: async () => { throw new Error("boom"); } });
    scheduler.register({ id: "paused", title: "paused", owner: "app:buzha", cadence: { everyMs: 1000 }, class: "light", enabled: () => false, run: async () => { throw new Error("must not run"); } });
    scheduler.observe({ id: "chatgpt", title: "ChatGPT", owner: "app:buzha", cadence: "hourly", where: "ChatGPT", kind: "external", managedBy: "ChatGPT" });
    await scheduler.tick(); await scheduler.drain();
    const view = Object.fromEntries(scheduler.list().jobs.map(j => [j.id, j]));
    expect(heavy).toBe(0); expect(view.heavy.lastSkipped).toMatch(/владельцу/);
    expect(view.broken).toMatchObject({ lastOk: false, failures: 1, lastError: "boom" });
    expect(view.paused.lastSkipped).toMatch(/приостановлено/);
    expect(scheduler.list().sources.map(s => s.id)).toEqual(["chatgpt"]);
    f.setMode("free"); f.advance(1000); await scheduler.tick(); await scheduler.drain(); expect(heavy).toBe(1);
  });

  it("waits firstDelayMs after every restart even when a persisted run is overdue", async () => {
    const f = await fixture();
    let runs = 0;
    const job = { id: "sentinel", title: "sentinel", owner: "system", cadence: { everyMs: 5 * 60_000 }, firstDelayMs: 30_000, class: "light" as const, run: async () => { runs++; } };
    const one = f.make(); one.register(job);
    await one.tick(); expect(runs).toBe(0);
    f.advance(30_000); await one.tick(); await one.drain(); expect(runs).toBe(1);
    await f.store.flush(); f.advance(10 * 60_000); // overdue when the server comes back
    const two = f.make(); two.register(job);
    await two.tick(); await two.drain(); expect(runs).toBe(1);
    f.advance(30_000); await two.tick(); await two.drain(); expect(runs).toBe(2);
  });

  it("writes a fast loop's state when its result changes and at most once a minute otherwise", async () => {
    const f = await fixture(), scheduler = f.make();
    let fail = false;
    scheduler.register({ id: "cycle", title: "cycle", owner: "app:secretary", cadence: { everyMs: 5000 }, class: "light", run: async () => { if (fail) throw new Error("down"); } });
    const saved = async () => { await f.store.flush(); return (await f.store.readState<Record<string, { runs: number; lastOk?: boolean }>>("schedules", {})).cycle; };
    await scheduler.tick(); await scheduler.drain(); expect((await saved()).runs).toBe(1);
    for (let i = 0; i < 3; i++) { f.advance(5000); await scheduler.tick(); await scheduler.drain(); }
    expect((await saved()).runs).toBe(1); // unchanged and within the minute: not rewritten
    fail = true; f.advance(5000); await scheduler.tick(); await scheduler.drain();
    expect(await saved()).toMatchObject({ lastOk: false });
    fail = false; f.advance(5000); await scheduler.tick(); await scheduler.drain();
    expect(await saved()).toMatchObject({ lastOk: true, runs: 5 });
    expect(scheduler.list().jobs[0].runs).toBe(5);
  });

  it("repeats a daily pass that met a busy computer instead of losing the day, a bounded number of times", async () => {
    const f = await fixture(); let runs = 0, error: Error | undefined = new Error("компьютер занят");
    const job = { id: "mail", title: "mail", owner: "x", cadence: { dailyAt: "11:00" }, class: "light" as const, run: async () => { runs++; if (error) throw error; },
      retry: { everyMs: 30 * 60_000, times: 2, when: (reason: unknown) => String(reason).includes("занят") } };
    let scheduler = f.make(); scheduler.register(job);
    const pass = async (minutes = 0) => { f.advance(minutes * 60_000); await scheduler.tick(); await scheduler.drain(); return scheduler.list().jobs[0]; };
    expect(await pass()).toMatchObject({ lastOk: false, nextDueAt: "2026-11-10T08:30:00.000Z" });
    expect((await pass(29)).runs + runs).toBe(1);
    scheduler = f.make(); scheduler.register(job); // a restart keeps the early repeat
    error = undefined;
    expect(await pass(1)).toMatchObject({ lastOk: true, nextDueAt: "2026-11-11T08:00:00.000Z" }); expect(runs).toBe(2);
    error = new Error("компьютер занят"); f.advance(23.5 * 60 * 60_000 - 30 * 60_000);
    await pass(30); await pass(30);
    expect(await pass(30)).toMatchObject({ lastOk: false, nextDueAt: "2026-11-12T08:00:00.000Z" }); expect(runs).toBe(5);
    error = new Error("ответ не разобран"); f.advance(23 * 60 * 60_000);
    expect(await pass()).toMatchObject({ nextDueAt: "2026-11-13T08:00:00.000Z" }); expect(runs).toBe(6);
  });
});
