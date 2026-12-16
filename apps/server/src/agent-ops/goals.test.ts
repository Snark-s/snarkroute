import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRegistry } from "./agents";
import { GoalService, type Goal } from "./goals";
import { AgentOpsStore } from "./store";
import type { AgentTaskService } from "./tasks";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "goal-ask-")); dirs.push(dir);
  const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 1) });
  const tasks = { attachGoals: () => undefined, list: () => [], cancel: async () => undefined } as unknown as AgentTaskService;
  const asked: Goal[] = [], answered: Array<{ goal: Goal; answer: string }> = [];
  const store = new AgentOpsStore(join(dir, "state"));
  const goals = new GoalService({ store, tasks, onOwnerQuestion: goal => asked.push(structuredClone(goal)), onOwnerAnswer: (goal, answer) => answered.push({ goal, answer }) });
  await goals.init();
  const agent = registry.app("driver", "Driver"), other = registry.app("stranger", "Stranger"), owner = registry.owner("test");
  const goal = await goals.create(agent, { title: "Исполнители работают в папке", deadline: "2026-11-12T21:00:00+03:00" });
  return { goals, store, tasks, agent, other, owner, goal, asked, answered };
}

describe("Goal progress is measured against its criterion", () => {
  it("measured conditions set the percentage; each needs a source; a closed goal is not measured", async () => {
    const f = await fixture();
    const view = await f.goals.measure(f.goal.id, f.agent, [{ id: "avatar", label: "аватар", done: true, source: "https://www.fl.ru/users/x/portfolio/" }, { id: "works", label: "3 работы", done: false, value: "0 из 3", source: "https://www.fl.ru/users/x/portfolio/" }]);
    expect(view.progress.percent).toBe(50); expect(view.progress.status).toBe("in_progress");
    expect((await f.goals.measure(f.goal.id, f.agent, [{ id: "works", done: true, value: "3 из 3", source: "fl.ru" }])).progress).toMatchObject({ percent: 100, status: "all_accepted" });
    expect(f.goals.view(f.goals.require(f.goal.id, f.owner)).measures?.find(m => m.id === "works")?.label).toBe("3 работы");
    await expect(f.goals.measure(f.goal.id, f.agent, [{ id: "x", label: "без источника", done: true }])).rejects.toThrow(/source/);
    await f.goals.close(f.goal.id, f.agent, "cancelled");
    await expect(f.goals.measure(f.goal.id, f.agent, [{ id: "x", label: "y", done: true, source: "z" }])).rejects.toThrow(/закрыта/);
  });
});

describe("A goal the owner holds", () => {
  it("is held and released by its driver or the owner, and survives a restart", async () => {
    // 24.11.2026: three repair goals burned the week's Codex quota; the owner: «Да, приостанови».
    const f = await fixture();
    const held = await f.goals.hold(f.goal.id, f.agent, true, "сжигает квоту без результата");
    expect(held.paused).toMatchObject({ by: f.agent.id, note: "сжигает квоту без результата" });
    const again = new GoalService({ store: f.store, tasks: f.tasks }); await again.init();
    expect(again.view(again.require(f.goal.id, f.owner)).paused?.note).toBe("сжигает квоту без результата");
    expect((await f.goals.hold(f.goal.id, f.owner, false)).paused).toBeUndefined();
  });
});

describe("A goal that needs the owner says so on the goal, not in a chat", () => {
  it("the question marks the goal «нужен ты» and is delivered once", async () => {
    const f = await fixture();
    expect(f.goals.view(f.goal).progress.status).toBe("no_stages");
    const view = await f.goals.ask(f.goal.id, f.agent, { reason: "owner_decision", text: "Поднять резерв Claude или закрыть цель по Codex?" });
    expect(view.progress.status).toBe("needs_owner");
    expect(view.ownerQuestion).toMatchObject({ reason: "owner_decision", by: f.agent.id });
    await f.goals.ask(f.goal.id, f.agent, { reason: "owner_decision", text: "Поднять резерв Claude или закрыть цель по Codex?" });
    expect(f.asked).toHaveLength(1);
    expect(f.goals.list(f.owner, { states: ["active"] })[0]!.ownerQuestion?.text).toMatch(/резерв/);
  });
  it("only D-03 reasons and a real question are accepted, and only on an open goal", async () => {
    const f = await fixture();
    await expect(f.goals.ask(f.goal.id, f.agent, { reason: "tool_failed", text: "Не работает инструмент" })).rejects.toThrow(/Причина/);
    await expect(f.goals.ask(f.goal.id, f.agent, { reason: "needs_money", text: "  " })).rejects.toThrow(/вопрос/);
    expect(f.asked).toHaveLength(0);
    await f.goals.close(f.goal.id, f.agent, "cancelled");
    await expect(f.goals.ask(f.goal.id, f.agent, { reason: "needs_money", text: "Дай денег" })).rejects.toThrow(/закрыта/);
  });
  it("keeps an unanswered question on a failed write and delivers once on retry", async () => {
    const f = await fixture();
    await f.goals.ask(f.goal.id, f.agent, { reason: "owner_decision", text: "Белый или синий?" });
    const fail = vi.spyOn(f.store, "writeState").mockRejectedValueOnce(new Error("offline"));
    await expect(f.goals.answer(f.goal.id, f.owner, "Белый", "receipt")).rejects.toThrow("offline");
    fail.mockRestore();
    expect(f.goals.openQuestions(f.owner)).toHaveLength(1);
    expect(f.answered).toHaveLength(0);
    await f.goals.answer(f.goal.id, f.owner, "Белый", "receipt");
    expect(f.answered).toHaveLength(1);
    const again = new GoalService({ store: f.store, tasks: f.tasks }); await again.init();
    expect(again.require(f.goal.id, f.owner).ownerAnswers).toEqual([expect.objectContaining({ decisionId: "receipt" })]);
  });

  it("only the owner answers; the answer clears the question, stays on the goal, reaches the driver and survives a restart", async () => {
    const f = await fixture();
    await f.goals.ask(f.goal.id, f.agent, { reason: "owner_decision", text: "Вариант А или Б?" });
    await expect(f.goals.answer(f.goal.id, f.agent, "А")).rejects.toThrow(/владелец/);
    await expect(f.goals.answer(f.goal.id, f.owner, " ")).rejects.toThrow(/текст/);
    const view = await f.goals.answer(f.goal.id, f.owner, "Вариант Б");
    expect(view.ownerQuestion).toBeUndefined();
    expect(view.progress.status).toBe("no_stages");
    expect(view.ownerAnswers).toEqual([expect.objectContaining({ question: "Вариант А или Б?", answer: "Вариант Б" })]);
    expect(f.answered).toEqual([expect.objectContaining({ answer: "Вариант Б" })]);
    await expect(f.goals.answer(f.goal.id, f.owner, "ещё раз")).rejects.toThrow(/нет открытого вопроса/);
    const again = new GoalService({ store: f.store, tasks: f.tasks }); await again.init();
    expect(again.view(again.require(f.goal.id, f.owner)).ownerAnswers?.[0]?.answer).toBe("Вариант Б");
  });
});
