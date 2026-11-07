import { describe, expect, it } from "vitest";
import { ownerQuestionBudgetText } from "./owner-question-budget";

describe("owner question states its actual blocker", () => {
  it("does not claim subscription exhaustion when the active time is spent and only one run was used", () => {
    const text = ownerQuestionBudgetText({ budget: true, reason: "Исчерпан бюджет выполнения задачи (активное время исполнителя и Приёмщика).", usage: { subscriptionRunsUsed: 1, limits: { subscriptionRuns: 42 } }, taskUsage: { activeMinutesUsed: 697.5, activeMinutesLimit: 210, subscriptionRunsUsed: 1, subscriptionRunsLimit: 42 } });
    expect(text).toContain("активное время"); expect(text).toContain("1 из 42"); expect(text).toContain("697.5 из 210");
    expect(text).not.toContain("закончился запас запусков"); expect(text).not.toContain("квота подписки");
  });
  it("keeps an external barrier unchanged instead of suggesting a budget extension", () => {
    expect(ownerQuestionBudgetText({ budget: false, reason: "Нужен первый вход в Telegram." })).toBe("Нужен первый вход в Telegram.");
  });
});
