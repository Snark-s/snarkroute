import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPreviewQueue, openPreviewAgentOps } from "./workshop-preview-agent-ops";

// The HTTP responses used by Chromium come from a reopened disposable queue.
// No listener, dispatch adapters, live scheduling, mail, or real owner credentials.
async function snapshot(directory: string) {
  const url = "http://127.0.0.1:4518";
  const hold = { dispatch: "manual" as const, handoff: { prompt: "Контекст для следующего исполнителя" } };
  const goal = "Контроль родительского поручения";
  const spec = { goal, idempotencyKey: "browser-fixture-parent", ...hold };
  const first = await createPreviewQueue(url, directory);
  const owner = first.registry.owner("fixture");
  const ids: string[] = [];
  try {
    const copies = await Promise.all(Array.from({ length: 6 }, () => first.tasks.submit(owner, spec)));
    const parent = copies[0].task;
    assert.equal(new Set(copies.map(row => row.task.id)).size, 1);
    assert.equal(copies.filter(row => !row.deduplicated).length, 1);
    const { task: child } = await first.tasks.submit(owner, {
      goal: "Контроль дочернего поручения", parentTaskId: parent.id, ...hold,
    });
    ids.push(parent.id, child.id);
    await first.tasks.pause(child.id, owner);
    assert.equal(child.state, "paused");
    const workspace = join(directory, "projects");
    await writeFile(join(workspace, "receipt.txt"), "fixture complete", "utf8");
    const { task: result } = await first.tasks.submit(owner, {
      goal: "Контроль принятого результата", parentTaskId: child.id, workspace,
      checks: [{ type: "file_contains", path: "receipt.txt", text: "fixture complete" }],
      criteria: [{ id: "proof", description: "Сохранён проверяемый результат", required: true, checkIndexes: [0], review: "machine" }],
    }, { inspectExisting: true });
    await first.tasks.verify(result.id, owner);
    assert.equal(result.state, "verified");
    ids.push(result.id);
  } finally {
    first.close();
    await first.tasks.drain();
  }
  const restored = await createPreviewQueue(url, directory);
  try {
    const retry = await restored.tasks.submit(restored.registry.owner("fixture"), spec);
    assert.equal(retry.task.id, ids[0]);
    assert.equal(retry.deduplicated, true);
    assert.equal(restored.tasks.list().length, 3);
    assert.ok(restored.tasks.get(ids[1])?.pauseRequestedAt);
    assert.ok(ids.slice(0, 2).every(id => restored.tasks.get(id)?.attempts.length === 0));
    assert.equal(restored.tasks.get(ids[2])?.attempts[0].strategy, "inspect_existing");
  } finally {
    restored.close();
    await restored.tasks.drain();
  }
  const api = await openPreviewAgentOps(url, directory);
  try {
    const prefix = "/api/agent-ops/";
    const login = await api.inject({ method: "POST", path: prefix + "owner-session", body: { code: "test-workshop" } });
    assert.equal(login.status, 200);
    const read = async (path: string) => {
      const response = await api.inject({ method: "GET", path: prefix + path, session: login.body.session });
      assert.equal(response.status, 200);
      return response.body;
    };
    const [board, parent, child, status, goals] = await Promise.all([
      read("tasks?view=board"), read("tasks/" + ids[0]), read("tasks/" + ids[1]), read("status"), read("goals"),
    ]);
    const accepted = await read("tasks/" + ids[2]);
    const trees = await Promise.all(ids.map(id => read(`tasks/${id}/tree`)));
    assert.equal(trees[0].tree.task.children[0].children[0].id, ids[2]);
    assert.deepEqual(trees[2].tree.parents.map((item: { id: string }) => item.id), ids.slice(0, 2));
    const denied = await api.inject({ method: "GET", path: prefix + `tasks/${ids[0]}/tree` });
    assert.ok([401, 403].includes(denied.status));
    assert.equal(JSON.stringify(denied.body).includes("Контроль"), false);
    assert.equal(board.total, 3);
    assert.equal(accepted.summary.lastProgress.kind, "accepted");
    assert.equal(accepted.task.result.checks[0].ok, true);
    assert.equal(child.relations.children[0].id, ids[2]);
    assert.equal(parent.relations.children[0].id, ids[1]);
    assert.equal(child.relations.parent.id, ids[0]);
    assert.equal(child.task.spec.handoff.prompt, hold.handoff.prompt);
    assert.equal(child.task.state, "paused");
    assert.equal(child.summary.lastProgress, undefined);
    assert.equal(JSON.stringify(board).includes(hold.handoff.prompt), false);
    return { ids, responses: { tasks: board, goals, status, ["tasks/" + ids[0]]: parent, ["tasks/" + ids[1]]: child, ["tasks/" + ids[2]]: accepted, ...Object.fromEntries(ids.map((id, index) => [`tasks/${id}/tree`, trees[index]])) } };
  } finally { await api.close(); }
}

async function main() {
  const directory = await mkdtemp(join(tmpdir(), "workshop-task-check-"));
  try {
    const data = await snapshot(directory);
    process.stdout.write("TASKS_FIXTURE=" + JSON.stringify(data) + "\n");
  } finally { await rm(directory, { recursive: true, force: true, maxRetries: 5 }); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
