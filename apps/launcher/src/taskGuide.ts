import type { QueueTask } from "./tasksModel";

/** The server decides what a task's state means (agent-ops/task-view.ts); this file only arranges it on the page. */
export type TaskViewStatus = "running" | "queued" | "checking" | "fixing" | "decision" | "failed" | "paused" | "done" | "cancelled";
export type TaskViewAction = "none" | "answer" | "dispatch" | "recheck" | "allow_network" | "resume" | "accept" | "integrate" | "restart" | "journal";
export type TaskView = { status: TaskViewStatus; label: string; reason: string; next: string; needsOwner: boolean; automatic: boolean; action: { kind: TaskViewAction; label: string }; stage: string; startedAt?: string };

export const STATUS_ICON: Record<TaskViewStatus, string> = { running: "🟢", queued: "🔵", checking: "🟣", fixing: "🟠", decision: "🟡", failed: "🔴", paused: "⚪", done: "✅", cancelled: "⚪" };
const LABEL: Record<TaskViewStatus, string> = { running: "Выполняется", queued: "В очереди", checking: "Проверяется", fixing: "Исправляется", decision: "Требуется решение", failed: "Не удалось", paused: "На паузе", done: "Готово", cancelled: "Отменено" };
const BY_STATE: Record<string, TaskViewStatus> = { running: "running", queued: "queued", waiting_window: "queued", waiting_resources: "queued", waiting_executor: "queued", awaiting_verification: "checking", verified: "done", failed: "failed", cancelled: "cancelled", blocked: "decision", unknown_outcome: "decision", paused: "paused" };

/** Without the server's verdict nothing is promised: no «continues by itself», no action. */
export function viewOf(task: QueueTask): TaskView {
  if (task.view) return task.view;
  const status = BY_STATE[task.state] ?? "paused";
  return { status, label: LABEL[status], reason: task.reason || "Сервер не сообщил причину.", next: "Сервер не передал следующий шаг.", needsOwner: false, automatic: false, action: { kind: "none", label: "" }, stage: "" };
}

const ORDER: TaskViewStatus[] = ["running", "fixing", "checking", "queued", "paused", "decision", "failed", "done", "cancelled"];

/** Every open task lands in exactly one place: the owner's decisions, the launch queue or the main list. */
export function boardSections(open: QueueTask[], queue: QueueTask[], reviews: QueueTask[]) {
  const taken = new Set([...queue, ...reviews].map(task => task.id));
  const rest = [...new Map(open.filter(task => !taken.has(task.id)).map(task => [task.id, task])).values()];
  const asks = (task: QueueTask) => { const view = viewOf(task); return view.needsOwner && (view.status === "decision" || view.status === "failed"); };
  // 26.12.2026, owner: tasks that were never started go first, above the ones already in work.
  const rank = (task: QueueTask) => { const { status } = viewOf(task); return status === "paused" && !task.attempts?.length ? -1 : ORDER.indexOf(status); };
  const sort = (a: QueueTask, b: QueueTask) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt);
  return { decisions: rest.filter(asks).sort(sort), main: rest.filter(task => !asks(task)).sort(sort) };
}

const more = (count: number) => count > 1 ? ` и ещё ${count - 1}` : "";

/** What is running, what is next, what is in the way, what is needed from the owner. */
export function boardAnswers(input: { complete: boolean; main: QueueTask[]; queue: QueueTask[]; decisions: number; firstDecision?: string }) {
  const busy = input.main.filter(task => ["running", "checking", "fixing"].includes(viewOf(task).status));
  const next = input.queue[0], late = input.complete ? "" : " Список загружен не полностью.";
  // Waiting for one's turn is not an obstacle.
  const stuck = input.queue.filter(task => !/исполнитель (занят|сейчас)|раньше ждёт|Запуск не начат|безопасн/i.test(viewOf(task).reason));
  const self = busy.length + input.queue.length > 0;
  return {
    running: busy.length ? `${viewOf(busy[0]!).label}: ${busy[0]!.title}${more(busy.length)}` : `Сейчас ничего не выполняется.${late}`,
    next: next ? `${next.title}${more(input.queue.length)}` : `Очередь пуста.${late}`,
    blocking: stuck.length ? `${stuck[0]!.title}: ${viewOf(stuck[0]!).reason}${more(stuck.length)}` : next && !busy.length ? viewOf(next).reason : `Ничего.${late}`,
    owner: input.decisions ? `Решений: ${input.decisions}${input.firstDecision ? `. Первое: ${input.firstDecision}` : ""}` : !input.complete ? "Список загружен не полностью." : self ? "Ничего. Система продолжит сама." : "Ничего. Новых запусков не будет, пока не поставишь задачу."
  };
}
