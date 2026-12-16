import { describe, expect, it } from "vitest";
import { deadlineText, goalStateText, splitGoalText } from "./GoalsPanel";

describe("Tasks tab: a goal is one line with a deadline and a confirmation criterion", () => {
  it("the «Критерий:» line becomes the criterion, the rest stays as details", () => {
    expect(splitGoalText("Критерий: на 3 SMS приходит ответ за 5 минут.\nОчередь: после цели 1.")).toEqual({ criterion: "на 3 SMS приходит ответ за 5 минут.", details: "Очередь: после цели 1." });
    expect(splitGoalText("Вступление\nКритерий успеха: файл открыт")).toEqual({ criterion: "файл открыт", details: "Вступление" });
  });
  it("a goal without that line says so instead of showing the whole text as a criterion", () => {
    expect(splitGoalText("Длинная постановка без критерия")).toEqual({ details: "Длинная постановка без критерия" });
    expect(splitGoalText(undefined)).toEqual({ details: "" });
  });
  it("the deadline shows days left and turns late after it passes", () => {
    const now = Date.parse("2026-11-11T12:00:00+03:00");
    expect(deadlineText("2026-11-14T21:00:00+03:00", now)).toMatchObject({ left: "осталось 4 дн.", late: false });
    expect(deadlineText("2026-11-11T21:00:00+03:00", now)).toMatchObject({ left: "меньше суток", late: false });
    expect(deadlineText("2026-11-09T21:00:00+03:00", now)).toMatchObject({ left: "просрочено на 2 дн.", late: true });
    expect(deadlineText(undefined, now)).toBeUndefined();
    expect(deadlineText("не дата", now)).toBeUndefined();
  });
});

describe("Tasks tab: goal progress", () => {
  const progress = { total: 0, verified: 0, failed: 0, cancelled: 0, active: 0, needsOwner: 0, percent: 0, status: "no_stages" };
  it("a goal with measured conditions shows them instead of «не начата»", () => {
    const measures = [{ id: "avatar", label: "аватар", done: true, checkedAt: "", source: "fl.ru" }, { id: "title", label: "заголовок", done: true, checkedAt: "", source: "fl.ru" }, { id: "works", label: "3 работы", done: false, value: "0 из 3", checkedAt: "", source: "fl.ru" }];
    expect(goalStateText({ progress, measures })).toBe("выполнено 2 из 3: ✓ аватар · ✓ заголовок · ✗ 3 работы (0 из 3)");
  });
  it("does not call a held goal with only paused stages work in progress", () => {
    const held = { paused: { note: "Ждём файл" }, progress: { ...progress, total: 2, active: 1, verified: 1, status: "in_progress" } };
    expect(goalStateText(held)).toBe("Этапов принято 1 из 2, незавершённых 1");
  });
  it("without measures and stages it is still honestly «не начата»", () => {
    expect(goalStateText({ progress })).toBe("не начата");
  });
  it("shows one accepted Buzha or incoming-message stage out of three", () => {
    expect(goalStateText({ progress: {
      total: 3, verified: 1, failed: 0, cancelled: 0, active: 2,
      needsOwner: 0, percent: 33, status: "in_progress"
    } })).toBe("в работе: принято 1 из 3");
  });
});
