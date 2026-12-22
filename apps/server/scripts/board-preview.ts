/** Read-only: what the Tasks page would show for the saved queue. Usage: tsx scripts/board-preview.ts <tasks folder> <out.json> */
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { handoffStatus } from "../src/agent-ops/handoff";
import { taskNotice, taskView } from "../src/agent-ops/task-view";
import type { AgentTask } from "../src/agent-ops/types";

const [folder, out] = process.argv.slice(2);
if (!folder || !out) throw new Error("tasks folder and output file are required");
const rows = [], counts: Record<string, number> = {};
for (const entry of await readdir(folder, { withFileTypes: true })) {
  const file = entry.isDirectory() ? join(folder, entry.name, "task.json") : entry.name.endsWith(".json") ? join(folder, entry.name) : undefined;
  const task = file && await readFile(file, "utf8").then(text => JSON.parse(text) as AgentTask, () => undefined);
  if (!task?.id || !task.spec) continue;
  const view = taskView(task), key = `${task.state} → ${view.status}/${view.action.kind}`;
  counts[key] = (counts[key] ?? 0) + 1;
  if (!["verified", "cancelled", "failed"].includes(task.state) || taskNotice(task)) console.log(`${task.id} [${task.state}] ${view.label} · ${view.stage} · ${task.title.slice(0, 60)}\n   ${view.reason.slice(0, 220)}\n   → ${view.next} [${view.action.label}]${taskNotice(task) ? ` notice=${taskNotice(task)!.key}` : ""}`);
  rows.push({ id: task.id, title: task.title, state: task.state, reason: task.reason, agentId: task.agentId, createdAt: task.createdAt, updatedAt: task.updatedAt, finishedAt: task.finishedAt, priority: task.priority, resourceOrigin: task.resourceOrigin, ownerReason: task.ownerReason,
    pauseRequestedAt: task.pauseRequestedAt, archivedAt: task.archivedAt, scheduleJobId: task.scheduleJobId ?? null, clientBound: Boolean(task.callerExecution), chain: task.chain, attempts: task.attempts.map(({ n, executor, model, outcome, startedAt }) => ({ n, executor, model, outcome, startedAt })), reviews: task.reviews?.slice(-3).map(({ id, at, decision, reason, reviewer }) => ({ id, at, decision, reason: reason.slice(0, 600), reviewer })),
    result: task.result ? { summary: task.result.summary?.slice(0, 1500), changedFiles: task.result.changedFiles } : undefined, workdir: task.workdir, view,
    spec: { dispatch: task.spec.dispatch, inputs: task.spec.inputs }, handoffStatus: task.spec.dispatch === "manual" ? handoffStatus(task) : undefined, handoff: task.handoff ? { dispatches: task.handoff.dispatches } : undefined });
}
console.log(counts);
await writeFile(out, JSON.stringify(rows), "utf8");
