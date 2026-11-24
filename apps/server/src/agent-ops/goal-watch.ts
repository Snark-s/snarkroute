import type { Goal, GoalView } from "./goals";
import type { AgentTask } from "./types";

/**
 * 14.11.2026 assessment (docs/assessments/2026-11-14-workshop-fitness.md): the Factory was stopped for three days and
 * its income goal had no stage, and nothing noticed; most work went into repairing the Workshop itself. Two plain
 * measures for the owner's morning digest: which goals have not moved, and how many accepted results this day were
 * about income rather than about the system.
 */

/** Income work (D-08): the Factory, sales, orders, clients, FL.ru. Everything else is the Workshop itself. */
const INCOME = /доход|выручк|продаж|заказ|клиент|фабрик|fl\.ru|заработ|income|revenue/i;

export function isIncomeGoal(goal: Pick<Goal, "title" | "description">): boolean {
  return INCOME.test(`${goal.title}\n${goal.description ?? ""}`);
}

export type StalledGoal = { goalId: string; title: string; hours: number; income: boolean };

/**
 * Active goals whose last movement (the newest stage update, or the goal's creation when it has no stage) is older
 * than `hours`. A goal waiting for the owner's answer is not stalled: it is already asked through the Secretary.
 */
export function stalledGoals(goals: GoalView[], now: number, hours = 24): StalledGoal[] {
  const out: StalledGoal[] = [];
  for (const goal of goals) {
    if (goal.state !== "active" || goal.ownerQuestion || goal.paused) continue;
    const last = Math.max(Date.parse(goal.createdAt), ...goal.stages.map(stage => Date.parse(stage.updatedAt)).filter(Number.isFinite));
    const idle = (now - last) / 3_600_000;
    if (idle >= hours) out.push({ goalId: goal.id, title: goal.title, hours: Math.floor(idle), income: isIncomeGoal(goal) });
  }
  return out.sort((a, b) => Number(b.income) - Number(a.income) || b.hours - a.hours);
}

/** Stages accepted in the last 24 hours, split into income goals and everything else. */
export function acceptedByKind(tasks: AgentTask[], goals: Array<Pick<Goal, "id" | "title" | "description">>, now: number): { income: number; system: number } {
  const income = new Set(goals.filter(isIncomeGoal).map(goal => goal.id));
  let incomeCount = 0, system = 0;
  for (const task of tasks) {
    if (task.state !== "verified" || now - Date.parse(task.finishedAt ?? task.updatedAt) > 24 * 3_600_000) continue;
    if (task.spec.goalId && income.has(task.spec.goalId)) incomeCount += 1; else system += 1;
  }
  return { income: incomeCount, system };
}

export function goalWatchLines(stalled: StalledGoal[], accepted: { income: number; system: number }): string[] {
  return [
    `Польза за сутки: принято по доходу — ${accepted.income}, по самой Мастерской и прочему — ${accepted.system}.`,
    ...(stalled.length ? [`Цели без движения больше суток (${stalled.length}):`,
      ...stalled.slice(0, 10).map(goal => `  ⚠ ${goal.title.slice(0, 100)} — ${goal.hours} ч${goal.income ? " · доход" : ""}`)] : [])
  ];
}
