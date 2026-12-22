import type { AgentTask } from "../agent-ops/types";
import { taskProgress } from "../agent-ops/executor-performance";
import type { SentinelDiagnostics } from "./sentinel";

type Operations = {
  tasks: AgentTask[];
  incomplete: boolean;
  locks: Array<{ state: string }>;
  jobs: Array<{ lastOk?: boolean }>;
};

// A long gap is a signal to investigate, never a reason to release a lock or retry a task.
export function operationDiagnostics(snapshot: Operations | undefined, now = Date.now()):
    Required<Pick<SentinelDiagnostics, "queue" | "locks" | "schedules">> {
  if (!snapshot) return { queue: { state: "unknown" }, locks: { state: "unknown" }, schedules: { state: "unknown" } };
  const { tasks, incomplete, locks, jobs } = snapshot;
  const running = tasks.filter(task => task.state === "running");
  const stalled = running.filter(task => {
    const start = Date.parse(task.attempts.at(-1)?.startedAt ?? task.createdAt);
    const progress = Date.parse(taskProgress(task)?.at ?? "");
    // File edits reported by a live session count: an hour of real editing is not a hang.
    const edited = Date.parse(task.attempts.at(-1)?.lastSignal?.editedAt ?? "");
    const last = Math.max(start, Number.isFinite(progress) ? progress : start, Number.isFinite(edited) ? edited : start);
    return !Number.isFinite(last) || now - last >= 30 * 60_000;
  }).length;
  const uncertain = tasks.filter(task => task.state === "unknown_outcome").length;
  const suspect = locks.filter(lock => lock.state === "suspect").length;
  const failed = jobs.filter(job => job.lastOk === false).length;
  return {
    queue: { state: stalled || uncertain || incomplete ? "warning" : "ok", running: running.length, stalled, uncertain, incomplete },
    locks: { state: suspect ? "warning" : "ok", suspect, total: locks.length },
    schedules: { state: failed ? "warning" : "ok", failed, total: jobs.length },
  };
}
