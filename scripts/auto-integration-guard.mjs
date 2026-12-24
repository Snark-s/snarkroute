/**
 * D-36: watches one automatic restart of SnarkRoute from outside, because the server it watches may never start again.
 * Started by the old server just before it goes. When the new one does not answer for five minutes of watching, the code
 * returns to the revision that was running (one new commit, documents and data stay) and the launcher starts it.
 * A server that answers, old or new, is never touched.
 *   node scripts/auto-integration-guard.mjs '{"before":"<revision>","startedAt":"...","tasks":[{"id":"...","merged":"..."}]}'
 */
import { spawn } from "node:child_process";
import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { commitCodeOf, rebuild } from "./workshop-rollback.mjs";

const POLLS = 60, POLL_MS = 5000;

export async function guard(root, { before, startedAt, tasks }, deps = {}) {
  const wait = deps.wait ?? (ms => new Promise(done => setTimeout(done, ms)));
  const health = deps.health ?? (() => fetch(`http://127.0.0.1:${process.env.API_PORT ?? 4317}/api/health`, { signal: AbortSignal.timeout(4000) }).then(response => response.ok ? response.json() : undefined).catch(() => undefined));
  const commit = deps.commit ?? commitCodeOf, build = deps.build ?? rebuild, now = () => new Date().toISOString(), folder = join(root, "data", "sentinel");
  const start = deps.start ?? (() => fetch(`http://127.0.0.1:${process.env.SNARKROUTE_LAUNCHER_CONTROL_PORT ?? 5176}/restart`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.SNARKROUTE_LAUNCHER_TOKEN ?? ""}` }, body: "{}", signal: AbortSignal.timeout(5000) }));
  const log = async entry => { await mkdir(folder, { recursive: true }); await appendFile(join(folder, "rollback.jsonl"), JSON.stringify({ at: now(), to: before, by: "auto", ...entry }) + "\n"); };
  // Counted in polls, not by the clock: a computer that slept in the middle must not look like a dead server.
  let good = 0, last;
  for (let poll = 0; poll < POLLS; poll += 1) {
    await wait(POLL_MS);
    last = await health();
    good = last && last.startedAt !== startedAt ? good + 1 : 0;
    if (good >= 3) return { outcome: "started" };
  }
  if (last) return { outcome: last.startedAt === startedAt ? "not_restarted" : "started" };
  try {
    await log({ event: "started" });
    const back = await commit(root, before, `revert: automatic restart did not start, return the code to ${before.slice(0, 8)}`);
    // Written before the start, so that the returned server already knows which results are not in it.
    const file = join(folder, "auto-rollback.json");
    await writeFile(`${file}.tmp`, JSON.stringify({ at: now(), to: before, commit: back, tasks }, null, 2)); await rename(`${file}.tmp`, file);
    const built = await build(root).then(() => true, () => false);
    await start().catch(() => undefined); // the launcher watchdog starts a dead server as well
    await log({ event: "applied", commit: back, rebuilt: built });
    return { outcome: "rolled_back", commit: back };
  } catch (error) { await log({ event: "failed", error: String(error?.message ?? error) }); return { outcome: "failed" }; }
}

/** The server that starts this is about to be stopped; the guard must outlive it. */
export function startGuard(root, input) {
  const child = spawn(process.execPath, [join(root, "scripts", "auto-integration-guard.mjs"), JSON.stringify(input)], { cwd: root, detached: true, stdio: "ignore", windowsHide: true });
  child.once("error", () => undefined); child.unref();
  return child.pid;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await guard(process.cwd(), JSON.parse(process.argv[2]));
