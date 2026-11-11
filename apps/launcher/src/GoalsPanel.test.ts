import { describe, expect, it } from "vitest";
import { deadlineText, splitGoalText } from "./GoalsPanel";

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
