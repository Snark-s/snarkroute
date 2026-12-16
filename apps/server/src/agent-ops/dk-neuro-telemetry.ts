import type { AgentTask, TaskEvent } from "./types";

// A deliberately narrow owner-only projection: no prompts, tool arguments/results, paths, credentials,
// raw event messages or undocumented estimates. Missing observations stay null, never fabricated.
export function projectTask(task: AgentTask) {
  const attempts = task.attempts.slice(-30).map(a => ({
    n: a.n, executor: a.executor, startedAt: a.startedAt, endedAt: a.endedAt ?? null,
    outcome: a.outcome ?? null, failureClass: a.failureClass ?? null,
    model: a.model ?? null, provider: a.provider ?? null,
    calls: (a.modelCalls ?? []).slice(-100).map(c => ({ at:c.at, model:c.model, provider:c.provider, ok:c.ok,
      tokens: typeof c.tokens === "number" && Number.isFinite(c.tokens) ? c.tokens : null })),
    tools: (a.toolCalls ?? []).slice(-100).map(c => ({ at:c.at, tool:c.tool, ok:c.ok })),
    modelCallCount: a.modelCalls?.length ?? 0, toolCallCount: a.toolCalls?.length ?? 0,
  }));
  return {...projectTaskSummary(task), attempts};
}
export function projectTaskSummary(task: AgentTask) {
  return {
    id: task.id, title: task.title, state: task.state, agentId: task.agentId,
    executor: task.executor ?? null, parentTaskId: task.chain.parentTaskId ?? null,
    rootTaskId: task.chain.rootTaskId, createdAt: task.createdAt, updatedAt: task.updatedAt,
    startedAt: task.startedAt ?? null, finishedAt: task.finishedAt ?? null,
    attemptCount: task.attempts.length,
  };
}
export function projectEvents(events: TaskEvent[]) {
  return events.slice(-500).map(e => ({ at: e.at, type: e.type }));
}
export function projectSnapshot(tasks: AgentTask[], at = new Date().toISOString()) {
  // Active work before historical work, then most recently updated.
  const terminal = new Set(["verified","failed","cancelled"]);
  const sorted = [...tasks].sort((a,b) => Number(terminal.has(a.state)) - Number(terminal.has(b.state)) ||
    b.updatedAt.localeCompare(a.updatedAt));
  return { ok:true, schemaVersion:1, source:"snarkroute-task-ledger", at,
    total: tasks.length, truncated: tasks.length > 120, tasks: sorted.slice(0,120).map(projectTaskSummary) };
}
