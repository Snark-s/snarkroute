import { taskView } from "./task-view";
import type { AgentTask, EffectRecord } from "./types";

/**
 * One tree per task from records that already exist: project → goal → parents → this task → subtasks, and inside the task
 * attempts → actions → checks → result. A projection for reading: it stores nothing and decides nothing. Only tasks the
 * reader may see are passed in; a link to any other task is reported as hidden, never by its title.
 */
export type TaskNode = { id: string; title: string; state: string; label: string; attempts: number; current?: true; children: TaskNode[]; more?: number };
export type TreeAction = { key: string; description: string; state: EffectRecord["state"]; at?: string; detail?: string };
export type TreeCheck = { at: string; /** The same verdict repeated in a row (a check that kept waiting) is one line with a count. */ repeats?: number; until?: string; decision: string; reason: string; reviewer?: string; confirmed: number; total: number; criteria: Array<{ id: string; description: string; status: string; reason: string }> };
export type TreeAttempt = { n: number; executor: string; model?: string; requestedModel?: string; effort?: string; startedAt: string; endedAt?: string; minutes: number; outcome: string; error?: string;
  files: string[]; tools: Array<{ name: string; count: number; failed: number }>; modelCalls: number; tokens?: number; costUsd?: number; load?: { ramMiB: number; vramMiB: number; gpuPercent: number; cpuPercent: number; samples: number }; actions: TreeAction[]; checks: TreeCheck[] };
export type TaskTree = { project?: { id: string; title: string }; goal?: { id: string; title: string; state: string }; parents: Array<{ id: string; title?: string; hidden?: true }>; task: TaskNode; hiddenChildren: number;
  stage: { label: string; status: string; next: string };
  time: { totalMinutes: number; workMinutes: number; reviewMinutes: number; waitingMinutes: number; resourceMinutes: number; pausedMinutes: number; finished: boolean };
  attempts: TreeAttempt[]; loose: { actions: TreeAction[]; checks: TreeCheck[] };
  result?: { summary: string; accepted: boolean; files: number; branch?: string; artifact: boolean; attempt?: number };
  discussions: Array<{ key: string; question: string; decided: boolean; messages: number; updatedAt: string }> };

const MAX_CHILDREN = 60, MAX_DEPTH = 6;
const minutes = (from: string, to: string | undefined, now: number) => Math.max(0, Math.round(((to ? Date.parse(to) : now) - Date.parse(from)) / 6_000) / 10);
/** Neighbouring checks with the same outcome become one: 7114 saved checks of 375 tasks are mostly the same wait. */
function folded(checks: TreeCheck[]): TreeCheck[] {
  const rows: TreeCheck[] = []; let last = "";
  for (const check of checks) {
    const key = JSON.stringify([check.decision, check.reviewer, check.criteria.map(item => [item.id, item.status])]);
    const row = rows.at(-1);
    // The newest reason is kept: it is the one that still matters.
    if (row && key === last) { row.repeats = (row.repeats ?? 1) + 1; row.until = check.at; row.reason = check.reason; row.criteria = check.criteria; }
    else rows.push({ ...check });
    last = key;
  }
  return rows;
}
const cut = (text: string | undefined, limit: number) => text === undefined ? undefined : text.length > limit ? text.slice(0, limit) + "…" : text;

export function taskTree(task: AgentTask, context: {
  /** Tasks of the same chain, and whether the reader may see each of them. */
  chain: AgentTask[]; canRead: (task: AgentTask) => boolean;
  usage: { waitingMinutes: number; resourceWaitingMinutes: number; pausedMinutes: number };
  goal?: { id: string; title: string; state: string }; projectTitle?: string;
  discussions?: Array<{ key: string; question: string; taskId?: string; decided: boolean; messages: number; updatedAt: string }>;
  now?: number;
}): TaskTree {
  const now = context.now ?? Date.now(), byId = new Map(context.chain.map(item => [item.id, item]));
  const kids = new Map<string, AgentTask[]>();
  for (const item of context.chain) if (item.chain.parentTaskId) kids.set(item.chain.parentTaskId, [...(kids.get(item.chain.parentTaskId) ?? []), item]);
  let hiddenChildren = 0;
  const visited = new Set<string>();
  const node = (item: AgentTask, depth: number): TaskNode => {
    visited.add(item.id);
    const all = (kids.get(item.id) ?? []).filter(child => !visited.has(child.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const open = all.filter(context.canRead); hiddenChildren += all.length - open.length;
    const shown = depth < MAX_DEPTH ? open.slice(0, MAX_CHILDREN) : [];
    return { id: item.id, title: item.title, state: item.state, label: taskView(item).label, attempts: item.attempts.length, ...(item.id === task.id ? { current: true as const } : {}),
      children: shown.map(child => node(child, depth + 1)), ...(open.length > shown.length ? { more: open.length - shown.length } : {}) };
  };
  const parents: TaskTree["parents"] = [], seen = new Set([task.id]);
  for (let id = task.chain.parentTaskId; id && !seen.has(id); ) {
    seen.add(id); const parent = byId.get(id);
    parents.unshift(parent && context.canRead(parent) ? { id, title: parent.title } : { id, hidden: true });
    id = parent?.chain.parentTaskId;
  }
  const criteria = new Map((task.contract?.criteria ?? []).map(item => [item.id, item.description]));
  const action = (effect: EffectRecord): TreeAction => ({ key: effect.key, description: cut(effect.description, 300)!, state: effect.state, at: effect.confirmedAt ?? effect.checkedAt ?? effect.startedAt, detail: cut(effect.detail, 600) });
  const reviews = (task.reviews ?? []).map(review => ({ attempt: review.attempt, view: { at: review.at, decision: review.decision, reason: cut(review.reason, 800)!, ...(review.reviewer ? { reviewer: [review.reviewer.executor, review.reviewer.model].filter(Boolean).join(" · ") } : {}),
    confirmed: review.criteria.filter(item => item.status === "confirmed").length, total: review.criteria.length,
    criteria: review.criteria.map(item => ({ id: item.criterionId, description: cut(criteria.get(item.criterionId), 300) ?? item.criterionId, status: item.status, reason: cut(item.reason, 400)! })) } satisfies TreeCheck }));
  const effects = task.effects ?? [], numbers = new Set(task.attempts.map(item => item.n));
  const attempts = task.attempts.map((item): TreeAttempt => {
    const tools = new Map<string, { count: number; failed: number }>();
    for (const call of item.toolCalls ?? []) { const row = tools.get(call.tool) ?? { count: 0, failed: 0 }; row.count += 1; if (!call.ok) row.failed += 1; tools.set(call.tool, row); }
    const calls = item.modelCalls ?? [], tokens = calls.reduce((sum, call) => sum + (call.tokens ?? 0), 0), cost = calls.reduce((sum, call) => sum + (call.costUsd ?? 0), 0);
    return { n: item.n, executor: item.executor, model: item.model, requestedModel: item.requestedModel, effort: item.effort, startedAt: item.startedAt, endedAt: item.endedAt, minutes: minutes(item.startedAt, item.endedAt, now),
      outcome: item.outcome ?? (item.endedAt ? "unknown" : "running"), error: cut(item.error, 800), files: (item.changedFiles ?? []).slice(0, 100), tools: [...tools].map(([name, row]) => ({ name, ...row })).sort((a, b) => b.count - a.count),
      modelCalls: calls.length, ...(tokens ? { tokens } : {}), ...(cost ? { costUsd: Math.round(cost * 10_000) / 10_000 } : {}), ...(item.load ? { load: item.load } : {}),
      actions: effects.filter(effect => effect.attempt === item.n).map(action), checks: folded(reviews.filter(review => review.attempt === item.n).map(review => review.view)) };
  });
  const view = taskView(task), finished = Boolean(task.finishedAt);
  const own = (task.attempts.filter(item => item.executor !== "external" && !item.resourceWait)).reduce((sum, item) => sum + minutes(item.startedAt, item.endedAt, now), 0);
  const round = (value: number) => Math.round(value * 10) / 10;
  return {
    ...(task.spec.projectId ? { project: { id: task.spec.projectId, title: context.projectTitle ?? task.spec.projectId } } : {}),
    ...(context.goal ? { goal: context.goal } : {}),
    parents, task: node(task, 0), hiddenChildren, stage: { label: view.stage, status: view.label, next: view.next },
    time: { totalMinutes: minutes(task.createdAt, task.finishedAt, now), workMinutes: round(own), reviewMinutes: round((task.reviewRuns ?? []).reduce((sum, run) => sum + minutes(run.startedAt, run.endedAt, now), 0)),
      waitingMinutes: round(context.usage.waitingMinutes), resourceMinutes: round(context.usage.resourceWaitingMinutes), pausedMinutes: round(context.usage.pausedMinutes), finished },
    attempts,
    // Nothing recorded is dropped: an action or a check without a known attempt is shown apart.
    loose: { actions: effects.filter(effect => effect.attempt === undefined || !numbers.has(effect.attempt)).map(action), checks: folded(reviews.filter(review => !numbers.has(review.attempt)).map(review => review.view)) },
    ...(task.result ? { result: { summary: cut(task.result.summary, 2_000) ?? "", accepted: task.state === "verified", files: task.result.changedFiles.length, branch: task.result.branch, artifact: Boolean(task.result.artifactPath), attempt: task.attempts.at(-1)?.n } } : {}),
    discussions: (context.discussions ?? []).filter(item => item.taskId === task.id && (item.decided || item.messages > 0)).map(({ key, question, decided, messages, updatedAt }) => ({ key, question: cut(question, 300)!, decided, messages, updatedAt })),
  };
}
