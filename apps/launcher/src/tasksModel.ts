/**
 * The Tasks tab sorted the way the owner reads it (30.11.2026: «Мне в первую очередь важны задачи, которые я явно
 * поставил. И регулярные. Во вторую очередь — кто жрёт сколько ресурсов»): mine, regular, spending, service.
 * Pure functions, so the sorting is tested apart from the page.
 */
export type Bucket = "mine" | "regular" | "service";
export type Attempt = { executor?: string; model?: string; outcome?: string; resourceWait?: boolean; budgetContinued?: boolean; startedAt?: string };
export type Review = { id?: string; at?: string; decision?: string; reason?: string; reviewer?: { executor?: string; model?: string; level?: string } | null };
export type QueueTask = { view?: import("./taskGuide").TaskView; integration?: { state: string; running?: string }; id: string; title: string; state: string; reason: string; agentId: string; createdAt?: string; updatedAt: string;
  spec: { goalId?: string; inputs?: string[]; dispatch?: "manual" | "auto" }; chain?: { parentTaskId?: string }; attempts?: Attempt[]; reviews?: Review[];
  priority?: number; nextAttemptAt?: string; resourceOrigin?: "owner" | "agent"; ownerReason?: string; finishedAt?: string; workdir?: string; executor?: string;
  reviewRetryAt?: string; clientBound?: boolean; goalState?: string; scheduleJobId?: string | null; source?: string; archivedAt?: string; nextStep?: string; pauseRequestedAt?: string;
  relations?: TaskRelations;
  lastProgress?: { at: string; kind: string }; lastSignal?: ExecutorSignal; executorState?: string; handoffStatus?: { code: string; label: string };
  handoff?: { dispatches?: Array<{ state: string; acceptedAt?: string; executor?: string; model?: string }> };
  ownerReviewHistory?: Array<{ reviewId: string; at: string; by: string; decision: "accept" | "rework"; note: string }>;
  foreman?: { ownerAcceptance?: { reviewId: string; at: string; quote: string } };
  result?: { summary?: string; changedFiles?: string[]; branch?: string; checks?: Array<{ ok: boolean; detail: string; check: { type: string; path?: string; command?: string; url?: string } }> };
};
export type TaskLink = Pick<QueueTask, "id" | "title" | "state">;
export type TaskRelations = { parent?: TaskLink; children: TaskLink[] };
export const taskUrl = (id: string) => "/agent-ops?task=" + encodeURIComponent(id);

const progressLabels = new Map([
  ["tool_result", "получен результат инструмента"],
  ["model_result", "получен ответ модели"],
  ["work_saved", "изменены файлы"],
  ["attempt_finished", "попытка завершена"],
  ["criterion_confirmed", "подтверждён критерий"],
  ["effect_confirmed", "подтверждено действие"],
  ["accepted", "результат принят"],
]);

export type ExecutorSignal = { at: string; text: string; steps: number; edits?: number; editedAt?: string };
/** Three separate facts: the executor exists, it answered, the task moved. This line is about the first two. */
export function signalText({ state, lastSignal, executorState }: Pick<QueueTask, "state" | "lastSignal" | "executorState">, when = (at: string) => new Date(at).toLocaleString("ru-RU")) {
  if (state !== "running" && state !== "unknown_outcome") return undefined;
  const lead = executorState === "detached" ? "Процесс жив, но связь с ним потеряна" : executorState === "unknown" ? "Процесс исполнителя не подтверждён" : "Исполнитель запущен";
  if (!lastSignal || !Number.isFinite(Date.parse(lastSignal.at))) return `${lead} · отклика пока не было`;
  return `${lead} · последний отклик ${when(lastSignal.at)} (${lastSignal.text}) · шагов ${lastSignal.steps}${lastSignal.edits && lastSignal.editedAt ? ` · правок файлов ${lastSignal.edits}, последняя ${when(lastSignal.editedAt)}` : ""}`;
}

export function progressText(
  { state, lastProgress }: Pick<QueueTask, "state" | "lastProgress">,
  when = (at: string) => new Date(at).toLocaleString("ru-RU")
) {
  const label = lastProgress && progressLabels.get(lastProgress.kind);
  if (lastProgress && label && Number.isFinite(Date.parse(lastProgress.at))) {
    return `Последнее продвижение · ${label} · ${when(lastProgress.at)}`;
  }
  return state === "running" ? "Продвижение пока не подтверждено" : undefined;
}

export type GoalLike = { id: string; source: string; createdBy: string; state: string; ownerAdopted?: { at: string } };
export type Job = { id: string; title: string; owner: string; cadence: string; runs: number; failures: number; lastOk?: boolean; lastFinishedAt?: string; lastError?: string; lastSkipped?: string; nextDueAt?: string; running?: boolean };

/** Goals the owner put in himself: from the Workshop form, Telegram or ChatGPT, never by an agent through MCP. */
const OWNER_SOURCES = new Set(["workshop", "telegram", "chatgpt"]);
// The same rule as the server's isOwnerGoal (agent-ops/goals.ts): an agent's goal the owner kept is his.
export const goalBucket = (goal: GoalLike): Bucket => goal.ownerAdopted || OWNER_SOURCES.has(goal.source) && !goal.createdBy.startsWith("mcp:") ? "mine" : "service";

/** Regular work the owner relies on, by scheduler job; the rest of the clock is service. */
export const OWNER_JOB = /^(partner\.outreach$|secretary\.digest$|buzha\.communications$|owner\.)/;
const REGULAR_TASKS: Array<{ job: string; title: RegExp }> = [
  { job: "partner.outreach", title: /^(Ежедневная адресная коммерческая рассылка|Выполни ежедневную адресную коммерческую рассылку)/ },
  { job: "buzha.communications", title: /^Обработай новое входящее/ }
];
export function regularJobOf(task: Pick<QueueTask, "title" | "agentId" | "scheduleJobId" | "spec">) {
  if (task.scheduleJobId !== undefined) return task.scheduleJobId ?? undefined;
  // Compatibility only for historical Buzha records without a recorded source.
  if (task.agentId !== "app:buzha" || task.spec.inputs?.includes("requested-by:owner")) return undefined;
  return REGULAR_TASKS.find(rule => rule.title.test(task.title))?.job;
}

export function taskBucket(task: QueueTask, goals: Map<string, GoalLike>, tasks: Map<string, QueueTask>, depth = 0): Bucket {
  const goal = task.spec.goalId ? goals.get(task.spec.goalId) : undefined;
  if (goal) return goalBucket(goal);
  if (regularJobOf(task)) return "regular";
  if (task.agentId === "owner" || task.spec.inputs?.includes("requested-by:owner") || task.resourceOrigin === "owner" && !task.chain?.parentTaskId) return "mine";
  const parent = task.chain?.parentTaskId ? tasks.get(task.chain.parentTaskId) : undefined;
  if (parent && depth < 16) return taskBucket(parent, goals, tasks, depth + 1);
  return "service";
}

const EXECUTOR: Record<string, string> = { codex_cli: "Codex", buzha_codex: "Codex", claude_code: "Claude", buzha_claude: "Claude", chatgpt_shift: "ChatGPT", freehand_cli: "Freehand", gemini_free: "Gemini",
  buzha_local: "локально", jabberwock: "локально", local_route: "локально", buzha_free: "бесплатная", api_free: "бесплатная", api_paid: "платный API",
  opencode_cli: "OpenCode", qoder_cli: "Qoder", external: "внешний" };
/** Smart, counted against a subscription: the owner watches these. */
export const isSubscription = (executor?: string) => /codex|claude|chatgpt|freehand/i.test(executor ?? "");
type Worker = { executor?: string; model?: string; state?: string };
/** Who is on the task: a choice that has not started yet comes first, the previous worker is only history. */
export function workerLabel(last?: Worker, chosen?: Worker): string {
  const worked = last?.executor ? modelLabel(last.executor, last.model) : "", picked = chosen?.executor ? modelLabel(chosen.executor, chosen.model) : "";
  if (!picked || !["scheduled", "sending"].includes(chosen?.state ?? "")) return worked || picked;
  return `выбран ${picked}${worked && worked !== picked ? ` · раньше работал ${worked}` : ""}`;
}

export function modelLabel(executor?: string, model?: string): string {
  const who = EXECUTOR[executor ?? ""] ?? executor ?? "?";
  const name = model ? model.split("/").pop()!.replace(/:free$/, "").replace(/^~/, "") : "";
  return name && !name.startsWith(who.toLowerCase()) ? `${who} · ${name}` : who;
}

export type Chip = { label: string; count: number; ok: number; subscription: boolean };
/** One chip per executor and model with how many attempts it made and how many succeeded. */
export function attemptChips(attempts: Attempt[] = []): Chip[] {
  const out = new Map<string, Chip>();
  for (const a of attempts) {
    if (a.resourceWait || a.budgetContinued || a.executor === "external") continue;
    const label = modelLabel(a.executor, a.model), chip = out.get(label) ?? { label, count: 0, ok: 0, subscription: isSubscription(a.executor) };
    chip.count++; if (a.outcome === "succeeded") chip.ok++; out.set(label, chip);
  }
  return [...out.values()];
}
export const reviewerLabels = (reviews: Review[] = []) => [...new Set(reviews.map(r => r.reviewer?.model ? modelLabel(r.reviewer.executor, r.reviewer.model) : "").filter(Boolean))];

export type Usage = { bucket: Bucket; subscription: number; cheap: number; reviews: number; tasks: number; models: Chip[] };
/** Attempts of the last `days` days per bucket: subscription (Codex, Claude, ChatGPT) apart from free and local ones. */
export function usageByBucket(tasks: QueueTask[], goals: Map<string, GoalLike>, now = Date.now(), days = 7): Usage[] {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const rows = new Map<Bucket, Usage & { chips: Map<string, Chip> }>();
  for (const bucket of ["mine", "regular", "service"] as Bucket[]) rows.set(bucket, { bucket, subscription: 0, cheap: 0, reviews: 0, tasks: 0, models: [], chips: new Map() });
  const inWindow = (at: string) => {
    const time = Date.parse(at);
    return time >= now - days * 86_400_000 && time <= now;
  };
  for (const task of tasks) {
    const created = task.createdAt ?? task.updatedAt;
    const attempts = (task.attempts ?? []).filter(a => !a.resourceWait && !a.budgetContinued && a.executor !== "external" && inWindow(a.startedAt ?? created));
    const reviews = (task.reviews ?? []).filter(r => inWindow(r.at ?? created));
    if (!inWindow(created) && !attempts.length && !reviews.length) continue;
    const row = rows.get(taskBucket(task, goals, byId))!;
    row.tasks++;
    for (const chip of attemptChips(attempts)) {
      if (chip.subscription) row.subscription += chip.count; else row.cheap += chip.count;
      const sum = row.chips.get(chip.label) ?? { ...chip, count: 0, ok: 0 }; sum.count += chip.count; sum.ok += chip.ok; row.chips.set(chip.label, sum);
    }
    row.reviews += reviews.filter(r => isSubscription(r.reviewer?.executor) || /gpt|claude|sonnet|opus/i.test(r.reviewer?.model ?? "")).length;
  }
  return [...rows.values()].map(({ chips, ...row }) => ({ ...row, models: [...chips.values()].sort((a, b) => b.count - a.count) }));
}

/** Machine verification and the owner's personal acceptance are independent. Only deliverables, not delegated substeps or routine work. */
export function ownerAccepted(task: QueueTask): boolean {
  const id = task.reviews?.at(-1)?.id;
  return task.state === "verified" && Boolean(id && (task.ownerReviewHistory?.some(r => r.reviewId === id && r.decision === "accept") || task.foreman?.ownerAcceptance?.reviewId === id) || /^Подтверждено владельцем/.test(task.reason));
}
export function needsOwnerReview(task: QueueTask, bucket: Bucket): boolean {
  return task.state === "verified" && task.reviews?.at(-1)?.decision === "accept" && Boolean(task.reviews?.at(-1)?.id)
    && !ownerAccepted(task) && !task.chain?.parentTaskId && !regularJobOf(task)
    && (bucket === "mine" || task.spec.dispatch === "manual");
}

export function dispatchNeedsReconciliation(task: QueueTask): boolean {
  if (task.spec.dispatch !== "manual" || task.state !== "paused") return false;
  const code = task.handoffStatus?.code;
  const last = task.handoff?.dispatches?.at(-1);
  return ["sending", "accepted", "running", "unknown"].includes(code ?? "") || ["sending", "accepted", "running"].includes(last?.state ?? "");
}

export function manualStatus(task: QueueTask): string | undefined {
  if (task.spec.dispatch !== "manual") return undefined;
  if (dispatchNeedsReconciliation(task)) return "Состояние запуска не подтверждено";
  if (task.handoffStatus) return task.handoffStatus.label;
  // Older APIs returned the complete dispatch record. A process alone does not prove receipt.
  const last = task.handoff?.dispatches?.at(-1);
  if (task.state === "paused" && last?.state === "scheduled") return task.pauseRequestedAt ? "На паузе" : "В очереди";
  if (task.state === "running" && !last?.acceptedAt) return "Приём не подтверждён";
  if (task.state === "paused" && last?.state === "finished" && task.reviews?.at(-1)?.decision !== "accept") return "Требуется доработка";
  if (task.state === "paused" && !task.pauseRequestedAt && !last) return "Готова к передаче";
  return undefined;
}

export type TaskLoadIssues = { directory: number; invalid: number; unreadable: number };
type BoardPage = { tasks: QueueTask[]; total?: number; revision?: string; loadIssues?: TaskLoadIssues };

/** Never merge pages across two orders. With a changing queue refresh once, then
 * leave the last good view on screen and let normal polling try again. */
export async function readBoardPages(load: (offset: number, limit: number) => Promise<BoardPage>, pages: number, limit = 500) {
  for (let pass = 0; pass < 2; pass++) {
    const rows = new Map<string, QueueTask>();
    let total = 0, revision: string | undefined;
    for (let i = 0; i < pages; i++) {
      const page = await load(i * limit, limit);
      if (!i) {
        total = page.total ?? page.tasks.length;
        revision = page.revision;
      } else if (revision !== page.revision || total !== page.total) break;
      const expected = Math.min(limit, total - rows.size);
      if (page.tasks.length !== expected) break;
      for (const task of page.tasks) rows.set(task.id, task);
      if (rows.size !== i * limit + expected) break;
      if (rows.size === total || i === pages - 1) return { tasks: [...rows.values()], total, loadIssues: page.loadIssues };
    }
  }
  throw new Error("Список задач изменился во время загрузки. Обнови его ещё раз.");
}

/** A missing goal is not evidence of closure (a partial read, or different access). */
export function closedGoal(task: QueueTask, goals: Map<string, GoalLike>): boolean {
  if (!task.spec.goalId) return false;
  const state = goals.get(task.spec.goalId)?.state;
  return state === "done" || state === "cancelled" || task.goalState === "done" || task.goalState === "cancelled";
}

/** A stage covers its task only if that stage is actually on the screen. Never drop a child
 * merely because it inherits the bucket of a parent, or a task whose goal was not loaded. */
export function taskGroups(tasks: QueueTask[], goals: Map<string, GoalLike & { stages?: Array<{ id: string }> }>) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const staged = new Set([...goals.values()].filter(g => g.state === "active").flatMap(g => g.stages?.map(s => s.id) ?? []));
  const myOpen: QueueTask[] = [], myPaused: QueueTask[] = [], serviceOpen: QueueTask[] = [], regularOpen: QueueTask[] = [];
  const myDone: QueueTask[] = [], serviceDone: QueueTask[] = [], regularDone: QueueTask[] = [];
  const handoffReady: QueueTask[] = [], reviewReady: QueueTask[] = [], agentWorking: QueueTask[] = [], reconciling: QueueTask[] = [];
  for (const task of byId.values()) {
    const bucket = taskBucket(task, goals, byId);
    const manual = task.spec.dispatch === "manual" && !task.clientBound;
    const done = ["verified", "failed", "cancelled"].includes(task.state);
    const closed = closedGoal(task, goals);
    if (!closed && manual && dispatchNeedsReconciliation(task)) reconciling.push(task);
    else if (!closed && manual && task.state === "paused" && !task.pauseRequestedAt && task.handoff?.dispatches?.at(-1)?.state !== "scheduled") handoffReady.push(task);
    else if (!closed && needsOwnerReview(task, bucket)) reviewReady.push(task);
    else if (staged.has(task.id) || (task.state === "blocked" && task.ownerReason)) continue;
    else if (manual || bucket === "mine") {
      if (task.state === "paused") myPaused.push(task);
      else (done ? myDone : myOpen).push(task);
    }
    else if (!closed && ["running", "awaiting_verification"].includes(task.state)) agentWorking.push(task);
    else if (bucket === "regular") (done ? regularDone : regularOpen).push(task);
    else (done ? serviceDone : serviceOpen).push(task);
  }
  return { myOpen, myPaused, myDone, serviceOpen, serviceDone, regularOpen, regularDone, handoffReady, reviewReady, agentWorking, reconciling };
}

/** Display base priority; the dispatcher still determines actual admission. */
export function launchQueue(tasks: QueueTask[]): QueueTask[] {
  return tasks.filter(task => ((task.state === "paused" && !task.pauseRequestedAt && task.handoff?.dispatches?.at(-1)?.state === "scheduled") || (["queued","waiting_window","waiting_resources","waiting_executor"].includes(task.state)
    && task.spec.dispatch !== "manual")) && !task.clientBound && !task.archivedAt && !["done","cancelled"].includes(task.goalState ?? ""))
    .sort((a,b) => Number(b.resourceOrigin === "owner") - Number(a.resourceOrigin === "owner")
      || (b.priority ?? 50) - (a.priority ?? 50) || (a.createdAt ?? a.updatedAt).localeCompare(b.createdAt ?? b.updatedAt) || a.id.localeCompare(b.id));
}
export function moveQueueRank(queue: QueueTask[], id: string, delta: -1 | 1): string[] | undefined {
  const row = queue.find(task => task.id === id);
  if (!row) return;
  const group = queue.filter(task => (task.resourceOrigin === "owner") === (row.resourceOrigin === "owner"));
  if (group.length > 100 || group.some(task => task.priority == null)) return;
  const index = group.findIndex(task => task.id === id), next = index + delta;
  if (next < 0 || next >= group.length) return;
  [group[index],group[next]] = [group[next],group[index]];
  return group.map(task => task.id);
}
