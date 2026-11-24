import { describe, expect, it } from "vitest";
import { acceptedByKind, goalWatchLines, isIncomeGoal, stalledGoals } from "./goal-watch";
import type { GoalView } from "./goals";
import type { AgentTask } from "./types";

// 14.11.2026 assessment: the Factory's income goal stood three days without a stage, and nothing showed it.
const NOW = Date.parse("2026-11-14T09:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const goal = (id: string, over: Partial<GoalView> = {}): GoalView => ({ id, title: id, source: "agent", createdBy: "x", assignee: "x", state: "active", priority: 50,
  createdAt: hoursAgo(72), updatedAt: hoursAgo(72), stages: [], progress: {} as never, ...over });
const stage = (h: number) => ({ id: "s", title: "s", state: "failed" as const, reason: "", after: [], agentId: "app:tove", updatedAt: hoursAgo(h) });

describe("goal watch", () => {
  it("tells income goals from work on the Workshop itself", () => {
    expect(isIncomeGoal({ title: "15. Фабрика сама находит и развивает источники дохода" })).toBe(true);
    expect(isIncomeGoal({ title: "4. Профиль Бужи на FL.ru" })).toBe(true);
    expect(isIncomeGoal({ title: "11. Задача останавливается, когда пропала среда" })).toBe(false);
  });

  it("a goal is stalled after a day without stage movement; a fresh stage or an open owner question is not", () => {
    const goals = [goal("15. Фабрика: доход"), goal("moving", { stages: [stage(2)] }), goal("old stage", { stages: [stage(30)] }),
      goal("asked", { ownerQuestion: { reason: "owner_decision", text: "?", at: "", by: "" } }), goal("new", { createdAt: hoursAgo(3) }), goal("done", { state: "done" }),
      goal("held", { paused: { at: hoursAgo(1), by: "owner" } })];
    const stalled = stalledGoals(goals, NOW);
    expect(stalled.map(g => [g.goalId, g.hours, g.income])).toEqual([["15. Фабрика: доход", 72, true], ["old stage", 30, false]]);
    expect(goalWatchLines(stalled, { income: 0, system: 3 }).join("\n")).toMatch(/по доходу — 0, по самой Мастерской и прочему — 3[\s\S]*⚠ 15\. Фабрика: доход — 72 ч · доход/);
  });

  it("counts accepted stages of the last day by kind of goal", () => {
    const task = (goalId: string | undefined, h: number, state = "verified") => ({ state, updatedAt: hoursAgo(h), spec: { goal: "g", ...(goalId ? { goalId } : {}) } }) as unknown as AgentTask;
    const goals = [{ id: "fl", title: "4. Профиль Бужи на FL.ru" }, { id: "fix", title: "11. Среда пропала" }];
    expect(acceptedByKind([task("fl", 2), task("fl", 30), task("fix", 1), task(undefined, 1), task("fl", 1, "failed")], goals, NOW)).toEqual({ income: 1, system: 2 });
  });
});
