import { TERMINAL_STATES, type AgentTask } from "../agent-ops/types";

/**
 * What really happened in the last 24 hours, read from the queue itself: no model, no agent's own report.
 * 13.11.2026 the owner asked the morning digest to say what was actually done, by all tasks, and why the rest
 * stands still. Accepted = verified by the Acceptor; an agent's "готово" is not counted.
 */
export type DayFacts = { accepted: AgentTask[]; acceptedWithoutOwner: number; failed: number; idle: Array<{ cause: string; count: number; oldestHours: number; example: string }>; idleOver24h: number };

const DAY_MS = 24 * 3_600_000;

/** One cause per waiting task, so the owner sees the few real bottlenecks instead of dozens of reasons. */
export function idleCause(task: Pick<AgentTask, "state" | "reason" | "ownerReason">): string {
  const reason = task.reason ?? "";
  if (task.state === "blocked" && task.ownerReason) return "вопрос владельцу";
  if (/Проверяющая модель/i.test(reason)) return "ждут проверяющую модель";
  if (/подписк|резерв владельца|квот|лимит/i.test(reason)) return "ждут открытия подписок (Codex/Claude)";
  if (/Нет разрешённой доступной модели|Подходящих исполнителей сейчас нет|Нет подходящего исполнителя/i.test(reason)) return "нет подходящего исполнителя";
  if (/подзадач/i.test(reason)) return "ждут свои подзадачи";
  if (/GPU|VRAM|RAM|ресурс|резерв задачи/i.test(reason)) return "ждут видеокарту или память";
  if (/окн|режим компьютера|Компьютер нужен/i.test(reason)) return "ждут свободного режима компьютера";
  if (task.state === "unknown_outcome") return "неизвестный исход внешнего действия";
  return reason.replace(/\s+/g, " ").slice(0, 80) || task.state;
}

export function dayFacts(tasks: AgentTask[], now: number): DayFacts {
  const since = now - DAY_MS;
  const at = (task: AgentTask) => Date.parse(task.finishedAt ?? task.updatedAt);
  const accepted = tasks.filter(task => task.state === "verified" && at(task) >= since).sort((a, b) => at(b) - at(a));
  const failed = tasks.filter(task => task.state === "failed" && at(task) >= since).length;
  const open = tasks.filter(task => !TERMINAL_STATES.has(task.state) && task.state !== "running");
  const groups = new Map<string, AgentTask[]>();
  for (const task of open) { const cause = idleCause(task); groups.set(cause, [...(groups.get(cause) ?? []), task]); }
  const idle = [...groups.entries()].map(([cause, list]) => {
    const oldest = list.reduce((a, b) => Date.parse(a.updatedAt) <= Date.parse(b.updatedAt) ? a : b);
    return { cause, count: list.length, oldestHours: Math.max(0, Math.round((now - Date.parse(oldest.updatedAt)) / 3_600_000)), example: oldest.title.slice(0, 90) };
  }).sort((a, b) => b.count - a.count);
  return { accepted, acceptedWithoutOwner: accepted.filter(task => task.agentId !== "owner").length, failed, idle,
    idleOver24h: open.filter(task => now - Date.parse(task.updatedAt) > DAY_MS).length };
}

/** The digest lines; goal titles come from the caller so a stage shows which goal it moved. */
export function dayFactLines(facts: DayFacts, goalTitle: (id: string) => string | undefined): string[] {
  const done = facts.accepted.slice(0, 10).map(task => `  ✓ ${task.title.slice(0, 100)}${task.spec.goalId && goalTitle(task.spec.goalId) ? ` → ${goalTitle(task.spec.goalId)}` : ""}`);
  return [
    `За сутки принято Приёмщиком: ${facts.accepted.length} (без тебя — ${facts.acceptedWithoutOwner}), не удалось: ${facts.failed}.`,
    ...done, facts.accepted.length > done.length ? `  … и ещё ${facts.accepted.length - done.length}` : "",
    facts.idle.length ? `Стоят (${facts.idle.reduce((sum, group) => sum + group.count, 0)}), причины:` : "Простаивающих задач нет.",
    ...facts.idle.slice(0, 6).map(group => `  • ${group.cause}: ${group.count}; дольше всех ${group.oldestHours} ч — «${group.example}»`),
    facts.idleOver24h ? `Без движения больше суток: ${facts.idleOver24h}.` : ""
  ].filter(Boolean);
}
