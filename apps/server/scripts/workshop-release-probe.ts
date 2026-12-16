/** Copied into each isolated export. No HTTP listener, live state, real executor or scheduled work. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import Fastify from "fastify";

async function main() {
  const root = resolve("../..");
  assert(/^\.workshop-release-/.test(root.split(/[\\/]/).at(-1) ?? ""));
  globalThis.fetch = async () => { throw Error("Offline release check"); };
  const { registerSettingsRoutes } = await import("../src/routes/settings");
  const { OwnerLoginCodes, registerAgentOpsRoutes } = await import("../src/routes/agent-ops");
  const { createPreviewQueue } = await import("./workshop-preview-agent-ops");
  const ops = await createPreviewQueue("http://127.0.0.1:4518", join(root, "state"));
  const app = Fastify(), codes = new OwnerLoginCodes();
  const prefix = "/api/agent-ops/";
  try {
    await registerSettingsRoutes(app);
    registerAgentOpsRoutes(app, { ops: Promise.resolve(ops), codes, performanceProjects: async () => ({ projects: [] }) });
    await app.ready();
    const response = await app.inject({ method: "GET", url: "/api/health" });
    const health = response.json();
    assert.equal(response.statusCode, 200);
    assert.equal(health.ok, true);
    assert.equal(health.service, "snarkroute-server");
    assert.equal(health.apiVersion, 1);
    assert.equal(health.snarkBrowserLiveVersion, 2);
    assert.deepEqual(health.launchSource, JSON.parse(process.env.SNARKROUTE_LAUNCH_SOURCE!));
    if (process.argv.includes("--seed")) {
      const owner = ops.registry.owner("fixture");
      for (const [goal, state] of [["Выбрать макет", "paused"], ["Проверить разворот", "verified"], ["Согласовать срок", "blocked"]]) {
        const { task } = await ops.tasks.submit(owner, { goal, dispatch: "manual", handoff: { prompt: goal } });
        const at = new Date().toISOString();
        Object.assign(task, { state, ...(state === "verified" ? { finishedAt: at } : {}) });
        await ops.store.saveTask(task);
        await ops.store.appendEvent(task.id, { at, type: "fixture", message: goal, data: { state } });
      }
      await ops.applyComputerProfile(owner, "regular");
      await ops.goals.create(owner, { title: "Печать издания" });
    }
    const session = await app.inject({ method: "POST", url: prefix + "owner-session", payload: { code: codes.issue() } });
    assert.equal(session.statusCode, 200);
    const headers = { "x-snarkroute-owner-session": session.json().session };
    const tasks = ops.tasks.list({ limit: Infinity });
    assert.equal(tasks.length, 3);
    const blocked = !!ops.tasks.startupIssues() || ops.locks.list().length > 0 || ops.dispatcher.list().length > 0 ||
      tasks.some(task => ["running", "unknown_outcome", "awaiting_verification"].includes(task.state));
    assert.equal(ops.modeState().manual?.profileId, "regular");
    const goals = await app.inject({ method: "GET", url: prefix + "goals", headers: { ...headers } });
    assert.equal(goals.statusCode, 200);
    assert.ok(goals.body.includes("Печать издания"));
    for (const task of tasks) {
      assert.equal(task.attempts.length, 0);
      const url = prefix + "tasks/" + task.id;
      assert.ok([401, 403].includes((await app.inject({ method: "GET", url })).statusCode));
      const detail = await app.inject({ method: "GET", url, headers: { ...headers } });
      assert.equal(detail.statusCode, 200);
      const saved = JSON.parse(await readFile(join(ops.store.taskDirectory(task.id), "task.json"), "utf8"));
      assert.equal(detail.json().task.state, saved.state);
      assert.equal(detail.json().events.at(-1).message, task.spec.goal);
      assert.ok(!detail.json().eventIssues);
    }
    const guest = await app.inject({ method: "GET", url: prefix + "status" });
    assert.equal(guest.statusCode, 200);
    console.log("PROBE=" + JSON.stringify({ health, guest: guest.json(), blocked, tasks: tasks.length, states: tasks.map(t => t.state).sort(),
      revision: health.launchSource.revision, api: health.apiVersion, browser: health.snarkBrowserLiveVersion,
      goals: 1, profile: ops.modeState().manual?.profileId }));
  } finally {
    await app.close();
    ops.close();
    await ops.tasks.drain();
    await ops.store.flush();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
