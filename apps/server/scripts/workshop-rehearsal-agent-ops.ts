import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { openPreviewAgentOps } from "./workshop-preview-agent-ops";

async function main() {
  const [root, ...taskIds] = process.argv.slice(2);
  assert(root && taskIds.length && taskIds.every(id => /^t-\d{8}-[a-f0-9]{8}$/.test(id)), "A staging root and saved task IDs are required");
  globalThis.fetch = async () => { throw new Error("Outgoing network is disabled for the recovery rehearsal"); };
  const api = await openPreviewAgentOps("http://127.0.0.1:4517", root);
  try {
    const taskPath = "/api/agent-ops/tasks/" + taskIds[0];
    const anonymous = await api.inject({ method: "GET", path: taskPath });
    assert([401, 403].includes(anonymous.status), "A copied task must require authorization");
    const login = await api.inject({ method: "POST", path: "/api/agent-ops/owner-session", body: { code: "test-workshop" } });
    assert.equal(login.status, 200);
    const session = login.body.session;
    let textResults = 0;
    let failedTasks = 0;
    for (const id of taskIds) {
      const directory = join(root, "agent-ops", "tasks", id);
      const saved = JSON.parse(await readFile(join(directory, "task.json"), "utf8"));
      const path = "/api/agent-ops/tasks/" + id;
      const detail = await api.inject({ method: "GET", path, session });
      assert.equal(detail.status, 200);
      assert.equal(detail.body.task.id, saved.id);
      assert.equal(detail.body.task.state, saved.state);
      assert.deepEqual(detail.body.task.attempts, saved.attempts);
      if (saved.state === "failed") failedTasks += 1;
      const events = await readFile(join(directory, "events.jsonl"), "utf8").catch(error => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      assert.deepEqual(detail.body.events, events.split(/\r?\n/).filter(Boolean).slice(-200).map(line => JSON.parse(line)));
      if (saved.state === "verified" && saved.result?.artifactPath) {
        const text = await readFile(join(directory, "result.md"), "utf8");
        const result = await api.inject({ method: "GET", path: path + "/text-result", session });
        assert.equal(result.status, 200);
        assert.equal(result.body.text, text.slice(0, 65_536));
        assert.equal(result.body.truncated, text.length > 65_536);
        textResults += 1;
      }
    }
    const goals = await api.inject({ method: "GET", path: "/api/agent-ops/goals", session });
    assert.equal(goals.status, 200);
    assert(Array.isArray(goals.body.goals));
    const summary = await api.inject({ method: "GET", path: "/api/agent-ops/tasks", session });
    assert.equal(summary.status, 200);
    assert(Array.isArray(summary.body.tasks));
    const profiles = await api.inject({ method: "GET", path: "/api/agent-ops/mode/profiles", session });
    assert.equal(profiles.status, 200);
    for (const period of ["day", "week", "month"]) {
      const report = await api.inject({ method: "GET", path: "/api/agent-ops/workshop-performance?period=" + period, session });
      assert.equal(report.status, 200);
      assert.equal(report.body.report.failureHistory.totalFailures, failedTasks);
    }
    assert.equal(api.handles("POST", taskPath + "/dispatch"), false);
    assert.equal(api.handles("POST", "/api/agent-ops/schedules"), false);
    console.log(JSON.stringify({ copiedTaskDetails: taskIds.length, textResults, goals: goals.body.goals.length, tasks: summary.body.tasks.length, failedTasks, unauthorizedStatus: anonymous.status, dispatchAllowed: false }));
  } finally {
    await api.close();
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
