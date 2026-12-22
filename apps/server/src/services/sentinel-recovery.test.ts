import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Sentinel, SENTINEL_RESTART_LIMIT, type SentinelAction, type SentinelTile } from "./sentinel";
import { attachSentinel } from "./sentinel-runtime";

// A real program on a real port: the test starts it, kills it and only watches what the Sentinel does.
const children: ChildProcess[] = [];
afterEach(async () => { for (const child of children.splice(0)) if (child.exitCode === null && !child.killed) { child.kill(); await once(child, "exit"); } });
const freePort = async () => { const server = createServer(); server.listen(0, "127.0.0.1"); await once(server, "listening"); const port = (server.address() as { port: number }).port; server.close(); await once(server, "close"); return port; };
async function program(port: number, body = "ok"): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", `require("http").createServer((q,r)=>r.end(${JSON.stringify(body)})).listen(${port},"127.0.0.1",()=>process.stdout.write("up"))`], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  children.push(child);
  await once(child.stdout!, "data");
  return child;
}

describe("a service that went away", () => {
  it("is found dead, started again and proved alive, with the reason in the journal and on the page", async () => {
    vi.stubEnv("SNARKROUTE_SENTINEL", "0");
    const dir = await mkdtemp(join(tmpdir(), "sentinel-recovery-")), app = Fastify(), port = await freePort();
    try {
      let running = await program(port), starts = 0;
      const tile: SentinelTile = { id: "tove", label: "Шорёк", url: `http://127.0.0.1:${port}`, watch: "always", owner: "tove", restart: async () => { starts += 1; running = await program(port); } };
      const watch = attachSentinel(app, { dataDir: dir, tiles: () => [tile], passportCheck: async () => ({ errors: [], warnings: [] }) });
      expect(await watch.runNow()).toMatchObject({ status: "ok", tiles: [{ ok: true, restarted: false }] });
      running.kill(); await once(running, "exit");
      expect(await watch.runNow()).toMatchObject({ status: "ok", tiles: [{ ok: true, restarted: true }] });
      expect(starts).toBe(1);
      expect(await (await fetch(tile.url)).text()).toBe("ok");
      const view = (await app.inject("/api/sentinel")).json();
      expect(view.actions).toMatchObject([{ tileId: "tove", action: "restarted", ok: true, reason: expect.stringMatching(/^порт закрыт: .+ После запуска отвечает$/) }]);
      expect(JSON.parse((await readFile(join(dir, "actions.jsonl"), "utf8")).trim())).toMatchObject({ label: "Шорёк", ok: true });
      // A healthy program is not touched again.
      await watch.runNow(); expect(starts).toBe(1);
    } finally { await app.close(); vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); }
  }, 20_000);

  it("is not started forever: after three starts that did not help a person is told, even if it came up in between", async () => {
    const actions: SentinelAction[] = [], restart = vi.fn(async () => undefined), answers = { up: false };
    let now = new Date("2026-12-22T10:00:00Z");
    const sentinel = new Sentinel({ now: () => now, portListening: async () => false, actionSink: action => { actions.push(action); }, fetchImpl: vi.fn(async () => new Response("", { status: answers.up ? 200 : 503 })) });
    const tile: SentinelTile = { id: "factory", label: "Фабрика", url: "http://127.0.0.1:18093", watch: "always", owner: "tove", restart };
    const later = async (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); return sentinel.checkTile(tile); };
    await sentinel.checkTile(tile);
    answers.up = true; expect((await later(5)).ok).toBe(true); answers.up = false;
    await later(5); await later(5);
    expect(restart).toHaveBeenCalledTimes(SENTINEL_RESTART_LIMIT);
    expect(await later(5)).toMatchObject({ ok: false, restartsExhausted: true });
    await later(5);
    expect(restart).toHaveBeenCalledTimes(SENTINEL_RESTART_LIMIT);
    expect(actions.map(item => item.action)).toEqual(["restarted", "restarted", "restarted", "restart_stopped"]);
    expect(actions.at(-1)!.reason).toContain("нужен человек");
    // An hour later it may try again.
    await later(60); expect(restart).toHaveBeenCalledTimes(SENTINEL_RESTART_LIMIT + 1);
  });

  it("leaves a stranger on the port alone", async () => {
    const port = await freePort(); await program(port, "чужой");
    const restart = vi.fn(async () => undefined), actions: SentinelAction[] = [];
    const sentinel = new Sentinel({ actionSink: action => { actions.push(action); }, fetchImpl: async () => new Response("", { status: 404 }) });
    expect(await sentinel.checkTile({ id: "buzha", label: "Бужа", url: `http://127.0.0.1:${port}`, watch: "always", owner: "snarkroute", restart })).toMatchObject({ ok: false, portConflict: true });
    expect(restart).not.toHaveBeenCalled(); expect(actions).toEqual([]);
  });
});
