import { resolve } from "node:path";
import { activeDispatch, handoffStatus } from "./handoff";
import { PROOF_OBSTACLE_LABELS } from "./proof-plan";
import type { AgentTask } from "./types";

/**
 * One owner-facing answer per task: what is happening, who acts next and whether the owner is needed. Pure: no lookups,
 * no models, no retries. Grew out of the projection prepared in task t-20261220-bfd33a48.
 */
export type TaskViewStatus = "running" | "queued" | "checking" | "fixing" | "decision" | "failed" | "paused" | "done" | "cancelled";
export type TaskViewAction = "none" | "answer" | "dispatch" | "recheck" | "allow_network" | "resume" | "accept" | "integrate" | "restart" | "journal";
export type TaskView = { status: TaskViewStatus; label: string; reason: string; next: string; needsOwner: boolean;
  /** True only when the system itself will continue without anyone. */ automatic: boolean;
  action: { kind: TaskViewAction; label: string }; stage: string; startedAt?: string };

export const TASK_VIEW_LABELS: Record<TaskViewStatus, string> = { running: "Выполняется", queued: "В очереди", checking: "Проверяется", fixing: "Исправляется", decision: "Требуется решение", failed: "Не удалось", paused: "На паузе", done: "Готово", cancelled: "Отменено" };
const OWNER: Record<string, string> = { needs_money: "Нужно решение о деньгах", owner_decision: "Нужен твой выбор", external_barrier: "Нужно действие, доступное только тебе", unobtainable_info: "Нужны сведения, которых нет у системы" };
const short = (value: string | undefined, fallback: string, limit = 360) => ((value ?? "").replace(/^(Готова к передаче|В очереди)[.:]\s*/, "").replace(/\s+/g, " ").trim() || fallback).slice(0, limit);
const NONE = { kind: "none" as const, label: "" };

/** Results accepted before this mechanism were merged by hand; they never ask for it. Substeps travel with their parent. */
const INTEGRATION_SINCE = "2026-12-22";
export function awaitsIntegration(task: AgentTask): boolean {
  if (task.state !== "verified" || !task.worktree || task.chain.parentTaskId || task.integration?.state === "applied") return false;
  if (!task.proof && !task.integration && (task.finishedAt ?? "") < INTEGRATION_SINCE) return false;
  return Boolean(task.integration || task.result?.changedFiles.length || task.proof?.labels.some(label => label.startsWith("изменения")));
}

/** D-36: set by auto-integration.ts while the owner's switch is on; the repository whose results the system moves itself. */
export const autoMove: { root?: string } = {};
const samePath = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
export function movesByItself(task: AgentTask): boolean {
  if (!autoMove.root || !task.worktree || task.chain.parentTaskId || task.integration || task.pauseRequestedAt || !samePath(task.worktree.repo, autoMove.root)) return false;
  if (task.autoHold && task.autoHold.attempt === (task.attempts.at(-1)?.n ?? 0)) return false;
  return awaitsIntegration(task) || task.state === "paused" && task.proof?.obstacle?.code === "needs_live";
}

export function taskView(task: AgentTask): TaskView {
  const attempt = task.attempts.at(-1), review = task.reviews?.at(-1), dispatch = activeDispatch(task), manual = task.spec.dispatch === "manual", obstacle = task.proof?.obstacle;
  const view = (status: TaskViewStatus, stage: string, reason: string, next: string, extra: Partial<Pick<TaskView, "needsOwner" | "automatic" | "action" | "label">> = {}): TaskView =>
    ({ status, label: TASK_VIEW_LABELS[status], stage, reason: short(reason, "Причина не указана"), next, needsOwner: false, automatic: false, action: NONE, ...(attempt?.startedAt ? { startedAt: attempt.startedAt } : {}), ...extra });
  const why = task.handoff?.dispatches.at(-1)?.stopped, stopped = why ? `Дальше сама не продолжаю: ${why}.` : "Сама не продолжится.";
  const ask = (stage: string, reason: string, next: string, kind: TaskViewAction, label: string) => view("decision", stage, reason, next, { needsOwner: true, action: { kind, label } });

  if (movesByItself(task)) return view("checking", "Перенос в Мастерскую", task.state === "paused" ? task.proof!.obstacle!.text : "Проверка пройдена.", "Перенесу сама, кнопок нажимать не нужно.", { automatic: true });
  const held = task.autoHold && task.autoHold.attempt === (task.attempts.at(-1)?.n ?? 0) ? task.autoHold.reason : undefined;
  if (task.state === "cancelled") return view("cancelled", "Закрыта", task.reason, "Запусков больше не будет.");
  if (task.state === "unknown_outcome" || task.effects?.some(effect => effect.state === "unknown") || manual && task.state === "paused" && handoffStatus(task).code === "unknown")
    return ask("Сверка исхода", "Неизвестно, чем закончился прошлый запуск или внешнее действие.", "Система не повторит его сама, чтобы не сделать одно и то же дважды.", "journal", "Проверить последнюю попытку");
  if (task.state === "blocked") return ask("Вопрос владельцу", `${OWNER[task.ownerReason ?? ""] ?? "Нужен твой ответ"}. ${task.reason}`, "После ответа система продолжит сама.", "answer", "Ответить");

  if (task.state === "verified") {
    const move = task.integration;
    if (awaitsIntegration(task) || move) {
      if (!move) return ask("Результат проверен", held ?? "Проверка пройдена, но изменения пока лежат в отдельной копии. В Мастерской их ещё нет.", "По кнопке система сверит их с основной веткой, проверит вместе и перенесёт.", "integrate", "Перенести в Мастерскую");
      if (move.state === "checking") return view("checking", "Перенос в Мастерскую", "Проверяю изменения вместе с текущей основной веткой.", "Перенесу, если всё сойдётся.", { automatic: true });
      if (move.rolledBack) return view("failed", "Возвращена прежняя версия", move.reason ?? "С этим результатом сервер не запустился.", "В Мастерской работает прежний код. Сама не продолжится.", { needsOwner: true, action: { kind: "dispatch", label: "Вернуть в работу" } });
      if (move.state === "conflict") return ask("Перенос остановлен", move.reason ?? "Правки пересеклись.", "Основная ветка не изменена. Исполнитель может согласовать правки.", "dispatch", "Отдать на согласование");
      if (move.state === "blocked" || move.state === "failed") return ask("Перенос остановлен", move.reason ?? "Перенос не выполнен.", "Основная ветка не изменена.", "integrate", "Повторить перенос");
      if (move.state === "applied" && move.running === "restart_required" && move.auto && !move.reason && autoMove.root) return view("checking", "Ждёт перезапуска", "Изменения уже в основной ветке.", "Перезапущу SnarkRoute сама, когда никто не работает.", { automatic: true });
      if (move.state === "applied" && move.running === "restart_required") return ask("Ждёт перезапуска", move.reason ?? "Изменения уже в основной ветке, но работающий SnarkRoute запущен раньше.", "После перезапуска система сама проверит, что работает новая версия.", "restart", "Перезапустить SnarkRoute");
    }
    return view("done", task.integration?.state === "applied" ? "Работает в Мастерской" : "Результат принят", task.reason, "Больше ничего не требуется.");
  }
  if (task.state === "awaiting_verification") {
    if (/^Готовлю окружение/.test(task.reason)) return view("fixing", "Подготовка проверки", task.reason, "После подготовки проверю тот же результат. Исполнитель не запускается.", { automatic: true });
    return view("checking", review?.decision === "wait_resource" ? "Ждёт проверяющую модель" : "Независимая проверка", task.reason, "Система закончит проверку сама.", { automatic: true });
  }
  if (task.state === "running") {
    if (review && review.decision !== "accept" && review.decision !== "wait_resource" && attempt && Date.parse(attempt.startedAt) > Date.parse(review.at)) return view("fixing", "Доработка после проверки", review.reason, "После доработки будет новая проверка.", { automatic: true });
    if (manual && dispatch && !dispatch.acceptedAt) return view("queued", "Передаётся исполнителю", "Исполнитель ещё не подтвердил, что принял задачу.", "Жду подтверждения. Повторно отправлять не нужно.", { automatic: true });
    return view("running", "Исполнитель работает", "Исполнитель подтвердил приём и работает.", "По окончании система сама проверит результат.", { automatic: true });
  }
  if (task.pauseRequestedAt) return view("paused", "Остановлена тобой", "Ты поставил задачу на паузу.", "Сама не продолжится.", { needsOwner: false, action: { kind: "resume", label: "Продолжить" } });
  if (dispatch?.state === "scheduled" || ["queued", "waiting_window", "waiting_resources", "waiting_executor"].includes(task.state)) {
    const returned = review && ["continue", "change_approach"].includes(review.decision);
    return view(returned && !manual ? "fixing" : "queued", dispatch?.auto ? "Доработка ждёт запуска" : "Ждёт запуска", task.reason, "Запустится сама, когда условия выполнятся.", { automatic: true });
  }
  if (obstacle) {
    const stage = PROOF_OBSTACLE_LABELS[obstacle.code];
    if (obstacle.action === "allow_network") return ask(stage, obstacle.text, "Готовый результат сохранён и ждёт только проверки.", "allow_network", "Разрешить загрузку пакетов");
    if (obstacle.code === "needs_live") return { ...ask(stage, obstacle.text, "Прими, перенеси в Мастерскую и посмотри. Не понравится, вернёшь на доработку.", "accept", "Принять"), reason: obstacle.text.slice(0, 1500) };
    if (obstacle.code === "insufficient_evidence" && (task.asked?.rounds ?? 0) >= 2) return ask(stage, obstacle.text, "Результат сохранён. Повторная проверка не запускает исполнителя.", "recheck", "Проверить ещё раз");
    if (obstacle.code === "insufficient_evidence") return ask(stage, obstacle.text, "Это не ошибка в работе: по доступным данным нельзя судить о части требований.", "dispatch", "Уточнить или вернуть в работу");
    const redo = obstacle.code === "defect" || obstacle.code === "no_result";
    // Only a real defect or an empty attempt is a failure of the work; everything else is a failure to check it.
    return redo ? view("failed", stage, obstacle.text, stopped, { needsOwner: true, action: { kind: "dispatch", label: "Вернуть в работу" } })
      : ask(stage, obstacle.text, "Результат сохранён. Повторная проверка не запускает исполнителя.", "recheck", "Проверить ещё раз");
  }
  if (task.state === "failed") return view("failed", "Закончилась неудачей", task.reason, "Сама не продолжится.", { needsOwner: true, action: manual ? { kind: "dispatch", label: "Вернуть в работу" } : { kind: "journal", label: "Посмотреть причину" } });
  if (!attempt) return view("paused", "Ещё не запускалась", "Задача подготовлена, исполнитель не выбран.", "Сама не начнётся: выбери исполнителя или поставь в очередь.", { needsOwner: true, action: { kind: "dispatch", label: "Выбрать исполнителя" } });
  const last = task.handoff?.dispatches.at(-1);
  if (last && ["failed", "refused"].includes(last.state)) return view("failed", last.state === "refused" ? "Запуск не состоялся" : "Исполнитель остановился", last.reason ?? task.reason, stopped, { needsOwner: true, action: { kind: "dispatch", label: "Вернуть в работу" } });
  // Results of the time before proof-plan.ts: finished, but never really checked.
  if (!task.proof && !review?.criteria.some(item => item.status === "missing")) return ask(PROOF_OBSTACLE_LABELS.not_run, "Исполнитель остановился, а независимой проверки ещё не было. Хорош результат или нет, пока неизвестно.", "Проверка не запускает исполнителя заново.", "recheck", "Проверить результат");
  return view("failed", "Результат не принят", review?.reason ?? task.reason, stopped, { needsOwner: true, action: { kind: "dispatch", label: "Вернуть в работу" } });
}

/** What deserves a message to the owner; the key makes one episode one message. Questions of blocked tasks have their own channel. */
export function taskNotice(task: AgentTask): { key: string; title: string; text: string } | undefined {
  const personal = (task.spec.dispatch === "manual" || task.agentId === "owner") && !task.chain.parentTaskId && !task.scheduleJobId;
  if (!personal || !task.attempts.length || ["blocked", "cancelled"].includes(task.state)) return undefined;
  const view = taskView(task);
  if (view.status !== "done" && !(view.needsOwner && ["decision", "failed"].includes(view.status))) return undefined;
  const title = view.status === "done" ? "Готово" : view.action.kind === "integrate" && !task.integration ? "Результат проверен" : view.action.kind === "restart" ? "Нужен перезапуск" : view.status === "failed" ? "Не удалось" : "Нужно твоё решение";
  return { key: [view.status, view.action.kind, task.attempts.length, task.integration?.state ?? "", task.proof?.obstacle?.code ?? ""].join(":"), title, text: `${view.reason}\n${view.next}` };
}
