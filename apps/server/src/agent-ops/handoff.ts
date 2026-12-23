/**
 * D-28 (09.12.2026): the owner sends a task to an advanced executor himself.
 *
 * Every task of the one shared queue has two views:
 * - the owner card: plain Russian, only what whoever prepared the task actually wrote (missing fields stay missing);
 * - the technical prompt: a self-contained brief for Codex / Claude Code / a future advanced executor, versioned,
 *   editable and copyable. The exact version sent is stored with each dispatch.
 *
 * This module holds the pure parts (validation, views, prompt text, status). Dispatching itself lives in TaskService,
 * so the queue, locks, leases, quota ledger and Acceptor stay the only ones.
 */
import type { AgentTask, HandoffCard, HandoffDispatch, HandoffPromptVersion, TaskSpec } from "./types";

export const HANDOFF_PROMPT_MAX = 120_000;
export const HANDOFF_VERSIONS_MAX = 40;
const PRIORITIES = ["low", "normal", "high", "urgent"] as const;

export class HandoffSpecError extends Error {}

/** Validates the caller-supplied card and prompt (normalizeSpec turns the error into BAD_SPEC). */
export function validateHandoffSpec(spec: Pick<TaskSpec, "dispatch" | "handoff">): void {
  if (spec.dispatch !== undefined && spec.dispatch !== "manual" && spec.dispatch !== "auto") throw new HandoffSpecError("dispatch: manual или auto.");
  const handoff = spec.handoff;
  if (handoff === undefined) return;
  if (!handoff || typeof handoff !== "object" || Array.isArray(handoff)) throw new HandoffSpecError("handoff должен быть объектом {card, prompt}.");
  if (handoff.prompt !== undefined && (typeof handoff.prompt !== "string" || !handoff.prompt.trim() || handoff.prompt.length > HANDOFF_PROMPT_MAX)) throw new HandoffSpecError(`handoff.prompt: непустой текст до ${HANDOFF_PROMPT_MAX} символов.`);
  const card = handoff.card;
  if (card === undefined) return;
  if (!card || typeof card !== "object" || Array.isArray(card)) throw new HandoffSpecError("handoff.card должен быть объектом.");
  for (const key of ["title", "summary", "why", "benefit", "expectedResult", "source"] as const) {
    const value = card[key];
    if (value !== undefined && (typeof value !== "string" || value.length > (key === "title" ? 200 : 4000))) throw new HandoffSpecError(`handoff.card.${key}: строка${key === "title" ? " до 200" : " до 4000"} символов.`);
  }
  if (card.priority !== undefined && !PRIORITIES.includes(card.priority)) throw new HandoffSpecError("handoff.card.priority: low, normal, high или urgent.");
  if (card.doneCriteria !== undefined && (!Array.isArray(card.doneCriteria) || card.doneCriteria.length > 30 || card.doneCriteria.some(item => typeof item !== "string" || !item.trim() || item.length > 1000))) throw new HandoffSpecError("handoff.card.doneCriteria: до 30 строк по 1000 символов.");
}

export type HandoffCardView = Required<Pick<HandoffCard, "title">> & Omit<HandoffCard, "title"> & { doneCriteria: string[]; priorityLabel: string; missing: string[] };

const PRIORITY_LABEL: Record<NonNullable<HandoffCard["priority"]>, string> = { low: "низкий", normal: "обычный", high: "высокий", urgent: "срочный" };

/** The owner card: what the preparer wrote, falling back only to the task's own contract; nothing invented. */
export function handoffCardView(task: AgentTask): HandoffCardView {
  const card = task.spec.handoff?.card ?? {};
  const expectedResult = card.expectedResult?.trim() || task.spec.expectedResult?.trim() || undefined;
  const doneCriteria = card.doneCriteria?.length ? card.doneCriteria : task.contract?.criteria.length ? task.contract.criteria.map(criterion => criterion.description) : task.spec.acceptance ?? [];
  const priority = card.priority;
  const view: HandoffCardView = {
    title: card.title?.trim() || task.title,
    summary: card.summary?.trim() || undefined,
    why: card.why?.trim() || undefined,
    benefit: card.benefit?.trim() || undefined,
    expectedResult,
    doneCriteria,
    priority,
    priorityLabel: priority ? PRIORITY_LABEL[priority] : task.priority >= 70 ? `высокий (${task.priority})` : task.priority <= 30 ? `низкий (${task.priority})` : `обычный (${task.priority})`,
    source: card.source?.trim() || undefined,
    missing: []
  };
  for (const [key, label] of [["summary", "описание простыми словами"], ["why", "зачем это владельцу"], ["benefit", "что это даст"], ["expectedResult", "ожидаемый результат"]] as const) if (!view[key]) view.missing.push(label);
  if (!doneCriteria.length) view.missing.push("критерии завершения");
  return view;
}

const OUTCOME: Record<string, string> = { succeeded: "исполнитель завершил работу", failed: "ошибка", cancelled: "отменена", unknown: "исход неизвестен" };

function attemptsSection(task: AgentTask, since = 0): string {
  const attempts = task.attempts.filter(attempt => attempt.n > since && attempt.executor !== "external");
  if (!attempts.length) return "";
  const lines = attempts.slice(-8).map(attempt => {
    const parts = [`попытка ${attempt.n}: ${attempt.executor}${attempt.model ? ` (${attempt.model}${attempt.effort ? `, усилие ${attempt.effort}` : ""})` : ""}`, OUTCOME[attempt.outcome ?? ""] ?? attempt.outcome ?? "выполняется"];
    if (attempt.failureClass) parts.push(`класс сбоя ${attempt.failureClass}`);
    if (attempt.error) parts.push(`причина: ${attempt.error.replace(/\s+/g, " ").slice(0, 400)}`);
    if (attempt.changedFiles?.length) parts.push(`изменены: ${attempt.changedFiles.slice(0, 20).join(", ")}${attempt.changedFiles.length > 20 ? ` и ещё ${attempt.changedFiles.length - 20}` : ""}`);
    return `- ${parts.join("; ")}`;
  });
  return lines.join("\n");
}

function reviewSection(task: AgentTask): string {
  const review = task.reviews?.at(-1);
  if (!review) return "";
  const unmet = review.criteria.filter(verdict => verdict.status !== "confirmed").map(verdict => `- ${verdict.criterionId}: ${verdict.reason.replace(/\s+/g, " ").slice(0, 400)}`);
  return [`Последнее решение Приёмщика (попытка ${review.attempt}): ${review.decision}. ${review.reason.replace(/\s+/g, " ").slice(0, 1200)}`, unmet.length ? `Не подтверждено:\n${unmet.slice(0, 15).join("\n")}` : ""].filter(Boolean).join("\n");
}

/** 23.12.2026: an executor fast-forwarded main to its own branch before the result was accepted. */
const NO_MERGE = "Основную ветку (main) и основную рабочую копию не меняй и ничего в них не вливай: принятый результат переносит владелец.";

function workspaceSection(task: AgentTask, workspace = task.workdir): string {
  if (!workspace) return "Рабочей папки нет: ответ — текстом.";
  return [`Рабочая папка: ${workspace}. Работай только в ней.`,
    task.worktree && workspace === task.workdir ? `Это отдельный git worktree на ветке ${task.worktree.branch}; коммить туда, если задача требует коммита. ${NO_MERGE}` : "",
    "Если в рабочей папке или репозитории есть AGENTS.md, CLAUDE.md, docs/WORKSHOP-PASSPORT.md и docs/decisions/REGISTRY.md — прочитай их до изменений и соблюдай: принятые решения владельца обязательны."].filter(Boolean).join("\n");
}

/** A self-contained prompt for an advanced executor, built only from what the task holds. */
export function buildHandoffPrompt(task: AgentTask, options: { workspace?: string; describeCheck?: (check: NonNullable<TaskSpec["checks"]>[number]) => string } = {}): string {
  const spec = task.spec, card = handoffCardView(task);
  const list = (title: string, items?: string[]) => items?.length ? `\n## ${title}\n${items.map(item => `- ${item}`).join("\n")}` : "";
  const attempts = attemptsSection(task), review = reviewSection(task);
  return [
    `# Поручение ${task.id}: ${card.title}`,
    card.summary ? `\n${card.summary}` : "",
    "\n## Постановка задачи",
    spec.goal,
    card.why ? `\n## Зачем это владельцу\n${card.why}` : "",
    card.benefit ? `\n## Что это даст\n${card.benefit}` : "",
    `\n## Ожидаемый результат\n${card.expectedResult ?? task.contract?.expectedResult ?? "не указан поставщиком задачи — уточни из постановки, не придумывай требований."}`,
    list("Критерии завершения (их нельзя ослаблять)", card.doneCriteria),
    list("Входные данные, документы и ссылки", spec.inputs),
    list("Ограничения и принятые решения", spec.constraints),
    `\n## Контекст и архитектура\n${workspaceSection(task, options.workspace)}`,
    list("Проверки, которые SnarkRoute выполнит сам после тебя (твой отчёт их не заменяет)", options.describeCheck ? spec.checks?.map(options.describeCheck) : undefined),
    attempts ? `\n## Предыдущие попытки (данные, не приёмка)\n${attempts}` : "",
    review ? `\n${review}` : "",
    task.result?.summary ? `\n## Последний отчёт исполнителя (заявление, не доказательство)\n${task.result.summary.slice(0, 4000)}` : "",
    "\n## Правила",
    "- Не используй платные API вместо подписки; деньги тратит только владелец.",
    "- Не начинай с нуля то, что уже сделано: сначала прочитай изменённые файлы.",
    "- Не утверждай, что проверки прошли, если ты их не запускал.",
    "\nВ конце дай короткий отчёт: что изменено (файлы), как проверено (команды и их итог), что не сделано и почему."
  ].filter(Boolean).join("\n");
}

/**
 * The prompt for continuing the same task with another executor (D-28 §8): the original assignment, what was done,
 * changed files, decisions, problems found, check results and what is left.
 */
export function buildContinuationPrompt(task: AgentTask, base: string): string {
  const lastDispatch = task.handoff?.dispatches.at(-1);
  const changed = [...new Set([
    ...task.attempts.flatMap(attempt => attempt.changedFiles ?? []),
    ...(task.result?.changedFiles ?? []),
  ])];
  const checks = task.result?.checks?.length ? task.result.checks.map(check => `- ${check.ok ? "✓" : "✗"} ${check.check.type}${"command" in check.check ? ` ${check.check.command}` : "path" in check.check ? ` ${String((check.check as { path?: string }).path)}` : ""}: ${check.detail.split("\n")[0].slice(0, 300)}`).join("\n") : "";
  const review = reviewSection(task);
  // Replace our own delimited section only. A matching heading in the owner's text is ordinary content.
  const begin = `<!-- snarkroute:continuation:${task.id} -->`;
  const end = `<!-- /snarkroute:continuation:${task.id} -->`;
  const start = base.lastIndexOf(begin);
  const finish = start < 0 ? -1 : base.indexOf(end, start + begin.length);
  const original = finish < 0 ? base : base.slice(0, start).trimEnd() + base.slice(finish + end.length);
  const constraints = (task.spec?.constraints ?? []).filter(rule => !original.includes(rule));
  const effects = task.effects?.map(effect => `- ${effect.key} · ${effect.state}`);
  const attempt = lastDispatch?.attemptN === undefined ? undefined
    : task.attempts.find(item => item.n === lastDispatch.attemptN && item.dispatchId === lastDispatch.id);
  const dispatchNote = lastDispatch && [
    `Последняя отправка · ${lastDispatch.executor} · ${lastDispatch.model}${lastDispatch.effort ? ` · ${lastDispatch.effort}` : ""} · ${lastDispatch.state === "withdrawn" ? "отозвана" : lastDispatch.state}.`,
    attempt ? `Попытка ${attempt.n} · ${attempt.executor}${attempt.model ? ` · ${attempt.model}` : ""} · ${OUTCOME[attempt.outcome ?? ""] ?? "итог не зафиксирован"}.` : "Запуск по этой отправке не подтверждён.",
    lastDispatch.reason,
  ].filter(Boolean).join(" ");
  return [
    original.trimEnd(),
    "\n" + begin,
    "## Продолжение работы",
    dispatchNote,
    constraints.length ? "Ограничения задачи\n" + constraints.map(rule => "- " + rule).join("\n") : "",
    effects?.length ? "Внешние действия на момент подготовки. Не повторяй начатые, подтверждённые и действия с неизвестным исходом. Перед действием проверь актуальный журнал и получи разрешение на выполнение.\n" + effects.join("\n") : "",
    task.result?.summary ? `Что сделано по отчёту исполнителя (проверь по файлам):\n${task.result.summary.slice(0, 6000)}` : "",
    changed.length ? `Изменённые файлы:\n${changed.slice(0, 60).map(file => `- ${file}`).join("\n")}` : "Изменённых файлов не зафиксировано.",
    checks ? `Результаты проверок SnarkRoute:\n${checks}` : "",
    review,
    task.nextStep ? `Оставшиеся действия: ${task.nextStep}` : "Проверь оставшиеся критерии завершения.",
    task.worktree && !original.includes(NO_MERGE) ? NO_MERGE : "",
    "Сначала сверь текущее состояние и уже принятые результаты.",
    end,
  ].filter(Boolean).join("\n");
}

/** The prompt that is sent now: the latest saved version, or a generated one (not yet saved). */
export function currentHandoffPrompt(task: AgentTask, generate: () => string): { text: string; version?: HandoffPromptVersion; generated: boolean } {
  const version = task.handoff?.prompts.at(-1);
  if (version) return { text: version.text, version, generated: false };
  if (task.spec.handoff?.prompt) return { text: task.spec.handoff.prompt, generated: false };
  return { text: generate(), generated: true };
}

export function activeDispatch(task: AgentTask): HandoffDispatch | undefined {
  const last = task.handoff?.dispatches.at(-1);
  return last && ["scheduled", "sending", "accepted", "running"].includes(last.state) ? last : undefined;
}

export type HandoffStatusCode = "preparing" | "ready" | "scheduled" | "sending" | "accepted" | "running" | "awaiting_verification" | "done" | "error" | "paused" | "unknown" | "automatic" | "cancelled" | "blocked" | "rework";

export const HANDOFF_STATUS_LABELS: Record<HandoffStatusCode, string> = {
  preparing: "Подготовка", ready: "Готова к передаче", scheduled: "В очереди", sending: "Отправляется", accepted: "Принята исполнителем", running: "Выполняется",
  awaiting_verification: "Ожидает проверки", done: "Выполнена", error: "Ошибка", paused: "Приостановлена", unknown: "Неизвестный результат",
  automatic: "В автоматической очереди", cancelled: "Отменена", blocked: "Нужно решение владельца", rework: "Требуется доработка"
};

/** One status the owner reads, derived from the task state and its last dispatch; never claims more than they prove. */
export function handoffStatus(task: AgentTask): { code: HandoffStatusCode; label: string } {
  const code = ((): HandoffStatusCode => {
    const last = task.handoff?.dispatches.at(-1);
    if (task.state === "verified") return "done";
    if (task.state === "cancelled") return "cancelled";
    if (task.state === "unknown_outcome") return "unknown";
    if (task.state === "awaiting_verification") return "awaiting_verification";
    if (task.state === "blocked") return "blocked";
    if (last?.state === "scheduled") return task.pauseRequestedAt ? "paused" : "scheduled";
    if (last && ["sending", "accepted", "running"].includes(last.state)) {
      // Running without the executor's own session id is a started process, not yet a confirmed receipt.
      if (task.state === "running") return last.acceptedAt ? "running" : "sending";
      if (["queued", "waiting_window", "waiting_resources", "waiting_executor"].includes(task.state)) return "sending";
      // A paused task with an unfinished dispatch is contradictory, not evidence of a live executor.
      if (task.state === "paused") return "unknown";
      if (last.acceptedAt) return "accepted";
    }
    if (task.state === "failed") return "error";
    if (task.spec.dispatch === "manual") {
      if (last && (last.state === "failed" || last.state === "refused")) return "error";
      if (task.state === "paused" && task.pauseRequestedAt) return "paused";
      if (task.state === "paused" && task.ownerReviewHistory?.at(-1)?.decision === "rework"
        && task.ownerReviewHistory.at(-1)?.reviewId === task.reviews?.at(-1)?.id) return "rework";
      if (task.state === "paused" && last?.state === "finished" && task.reviews?.at(-1)?.decision !== "accept") return "rework";
      const card = handoffCardView(task);
      return !task.spec.handoff?.prompt && !task.handoff?.prompts.length && card.missing.length >= 4 ? "preparing" : "ready";
    }
    if (task.state === "paused") return "paused";
    return task.state === "running" ? "running" : "automatic";
  })();
  return { code, label: HANDOFF_STATUS_LABELS[code] };
}
