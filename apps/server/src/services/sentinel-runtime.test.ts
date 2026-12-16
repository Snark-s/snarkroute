import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { Sentinel, SentinelRunResult, SentinelTile } from "./sentinel";
import { attachSentinel, passportTicket, sentinelTiles, workshopDiagnostics } from "./sentinel-runtime";

const result = (): SentinelRunResult => ({
  checkedAt: "2026-10-20T14:00:00.000Z", tiles: [], tickets: [], status: "ok",
  pulse: { agent: "snarkroute-sentinel", where: "SnarkRoute", schedule: "5m", lastPulse: "2026-10-20T14:00:00.000Z", result: "ok", status: "ok" }
});
const clean = async () => ({ errors: [], warnings: [] });

describe("attachSentinel", () => {
  const dirs: string[] = [];
  afterEach(async () => { await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))); delete process.env.SNARKROUTE_SENTINEL; });

  it("records disk pressure and the age of the verified archive without logging its path", async () => {
    process.env.SNARKROUTE_SENTINEL = "0";
    const dir = await mkdtemp(join(tmpdir(), "sentinel-")); dirs.push(dir);
    const at = new Date("2026-12-13T00:00:00Z");
    const path = join(dir, "backup-status.json");
    await writeFile(path, JSON.stringify({
      state: "failed", bundle: { name: "archive.zip", sha256: "a".repeat(64) },
      steps: [{ id: "verify", state: "done", at: "2026-12-04T00:00:00Z" }],
    }));
    const readDisk = async () => ({ blocks: 3_000_000, bavail: 500_000, bsize: 4096 });
    const diagnostics = () => workshopDiagnostics(dir, path, at, readDisk);
    const app = Fastify();
    const fake = { runOnce: async () => result(), stop: () => {} } as unknown as Sentinel;
    const wired = attachSentinel(app, { dataDir: dir, sentinel: fake, tiles: () => [], passportCheck: clean, diagnostics });
    const run = await wired.runNow();
    expect(run.diagnostics).toEqual({
      disk: { state: "warning", freeBytes: 2_048_000_000 },
      backup: { state: "warning", verifiedAt: "2026-12-04T00:00:00Z" },
    });
    const served = (await app.inject({ method: "GET", url: "/api/sentinel" })).json().latest;
    expect(served.diagnostics).toEqual(run.diagnostics);
    const persisted = await readFile(join(dir, "latest.json"), "utf8");
    expect(JSON.parse(persisted).diagnostics).toEqual(run.diagnostics);
    expect(persisted).not.toContain("archive.zip");
    await app.close();
  });

  it("publishes a single combined pulse, coalesces overlapping checks and recovers", async () => {
    process.env.SNARKROUTE_SENTINEL = "0";
    const dir = await mkdtemp(join(tmpdir(), "sentinel-")); dirs.push(dir);
    const app = Fastify();
    let count = 0;
    const fake = { runOnce: async () => { count++; return result(); }, stop: () => {} } as unknown as Sentinel;
    const wired = attachSentinel(app, { dataDir: dir, sentinel: fake, tiles: () => [], passportCheck: clean,
      diagnostics: async () => {
        if (count === 2) throw new Error("probe unavailable");
        return { disk: { state: count === 1 ? "warning" : "ok" }, backup: { state: "ok" } };
      } });
    const [a, b] = await Promise.all([wired.runNow(), wired.runNow()]);
    expect(count).toBe(1);
    expect(b).toBe(a);
    expect(a.status).toBe("degraded");
    expect(JSON.parse(await readFile(join(dir, "pulse.json"), "utf8"))).toMatchObject({ status: "ждёт", result: "ждёт" });
    expect((await wired.runNow()).status).toBe("degraded");
    expect((await wired.runNow()).pulse.status).toBe("ok");
    await app.close();
  });

  it("reports missing or unverified backup evidence and inaccessible disk as unknown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sentinel-")); dirs.push(dir);
    const path = join(dir, "backup-status.json");
    await writeFile(path, JSON.stringify({
      state: "done", bundle: { sha256: "a".repeat(64) }, steps: [{ id: "verify", state: "failed" }],
    }));
    const result = await workshopDiagnostics(dir, path, new Date(), async () => { throw new Error("unavailable"); });
    expect(result).toEqual({ disk: { state: "unknown" }, backup: { state: "unknown" } });
  });

  it("serves the latest run and writes latest.json without starting timers when disabled", async () => {
    process.env.SNARKROUTE_SENTINEL = "0";
    const dir = await mkdtemp(join(tmpdir(), "sentinel-")); dirs.push(dir);
    const app = Fastify();
    const fake = { runOnce: async () => result(), stop: () => {} } as unknown as Sentinel;
    const wired = attachSentinel(app, { dataDir: dir, sentinel: fake, tiles: () => [], passportCheck: clean });
    const before = await app.inject({ method: "GET", url: "/api/sentinel" });
    expect(before.json()).toMatchObject({ ok: true, enabled: false, latest: null });
    await wired.runNow();
    const after = await app.inject({ method: "GET", url: "/api/sentinel" });
    expect(after.json().latest.status).toBe("ok");
    expect(JSON.parse(await readFile(join(dir, "latest.json"), "utf8")).status).toBe("ok");
    await app.close();
  });

  it("turns passport drift into a ticket at most once a day", async () => {
    process.env.SNARKROUTE_SENTINEL = "0";
    const dir = await mkdtemp(join(tmpdir(), "sentinel-")); dirs.push(dir);
    let clock = Date.parse("2026-11-02T12:00:00Z");
    let checks = 0;
    const app = Fastify();
    const fake = { runOnce: async () => result(), stop: () => {} } as unknown as Sentinel;
    const wired = attachSentinel(app, { dataDir: dir, sentinel: fake, tiles: () => [], now: () => new Date(clock),
      passportCheck: async () => { checks += 1; return { errors: [], warnings: ["tove: в рабочей копии build/x, main = abc"] }; } });
    expect((await wired.runNow()).tickets.map(t => t.reason)).toEqual(["passport_drift"]);
    clock += 60 * 60_000;
    const unchanged = await wired.runNow();
    expect(unchanged.tickets).toEqual([]);
    expect(unchanged.status).toBe("degraded");
    clock += 24 * 60 * 60_000;
    expect((await wired.runNow()).tickets.map(t => t.reason)).toEqual(["passport_drift"]);
    expect(checks).toBe(2);
    const tickets = (await readFile(join(dir, "tickets.jsonl"), "utf8")).trim().split("\n");
    expect(tickets).toHaveLength(2);
    expect(JSON.parse(await readFile(join(dir, "passport.json"), "utf8")).warnings).toHaveLength(1);
    await app.close();
  });

  it("hands the pulse to the Workshop clock and falls back to its own timer only without it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sentinel-")); dirs.push(dir);
    let runs = 0;
    const fake = { runOnce: async () => { runs += 1; return result(); }, stop: () => {} } as unknown as Sentinel;
    const handed: Array<{ everyMs: number; firstDelayMs: number; run: () => Promise<unknown> }> = [];
    const app = Fastify();
    attachSentinel(app, { dataDir: dir, sentinel: fake, tiles: () => [], passportCheck: clean, firstRunMs: 5, intervalMs: 60_000,
      clock: async job => { handed.push(job); return true; } });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(runs).toBe(0); // no own timer beside the clock
    expect(handed).toHaveLength(1); expect(handed[0]).toMatchObject({ everyMs: 60_000, firstDelayMs: 5 });
    await handed[0].run(); expect(runs).toBe(1);
    await app.close();

    const fallback = Fastify();
    attachSentinel(fallback, { dataDir: dir, sentinel: fake, tiles: () => [], passportCheck: clean, firstRunMs: 5, intervalMs: 60_000, clock: async () => false });
    await fallback.ready();
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(runs).toBe(2);
    await fallback.close();
  });
});

describe("keep-alive for autonomous apps", () => {
  const tiles: SentinelTile[] = [
    { id: "tove", label: "tove", url: "http://127.0.0.1:4890", healthPath: "/api/health", watch: "always", owner: "tove" },
    { id: "factory", label: "factory", url: "http://127.0.0.1:4891", healthPath: "/api/health", watch: "always", owner: "tove" },
    { id: "ollama_inference", label: "ollama", url: "http://127.0.0.1:11434", healthPath: "/api/version", watch: "when_running" }
  ];

  it("gives a restart to apps the owner left running and none to the rest", async () => {
    const started: string[] = [];
    const wired = sentinelTiles({ tiles, intent: () => "run", start: async id => { started.push(id); } });
    expect(wired.find(t => t.id === "ollama_inference")?.restart).toBeUndefined();
    await wired.find(t => t.id === "tove")!.restart!();
    await wired.find(t => t.id === "factory")!.restart!();
    expect(started).toEqual(["tove", "factory"]);
  });

  it("never restarts an app the owner deliberately stopped and stops calling its absence a failure", () => {
    const wired = sentinelTiles({ tiles, intent: id => id === "factory" ? "stopped" : "run", start: async () => {} });
    const factory = wired.find(t => t.id === "factory")!;
    expect(factory.restart).toBeUndefined();
    expect(factory.watch).toBe("when_running");
    expect(wired.find(t => t.id === "tove")!.restart).toBeDefined();
  });

  it("a clean passport check produces no ticket", () => {
    expect(passportTicket({ errors: [], warnings: [] }, new Date())).toBeUndefined();
    expect(passportTicket({ errors: ["нет паспорта"], warnings: [] }, new Date())?.detail).toContain("ошибка: нет паспорта");
  });
});
