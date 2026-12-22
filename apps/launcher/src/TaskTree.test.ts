import { describe, expect, it } from "vitest";
import { attemptLine, duration, timeLine } from "./TaskTree";

describe("task tree wording", () => {
  it("writes durations the way people read them", () => {
    expect([0, 0.4, 7, 60, 135, 1500, 4320].map(duration)).toEqual(["0 мин", "меньше минуты", "7 мин", "1 ч", "2 ч 15 мин", "1 дн. 1 ч", "3 дн."]);
  });
  it("leaves out parts of the time that were not measured", () => {
    const time = { totalMinutes: 90, workMinutes: 30, reviewMinutes: 0, waitingMinutes: 40, resourceMinutes: 0, pausedMinutes: 0, finished: false };
    expect(timeLine(time)).toBe("С постановки 1 ч 30 мин · исполнитель 30 мин · ожидание 40 мин");
    expect(timeLine({ ...time, finished: true })).toMatch(/^Всего/);
  });
  it("shows when the model that answered is not the one that was asked for", () => {
    const item = { n: 2, executor: "codex_cli", model: "a", requestedModel: "b", startedAt: "", minutes: 3, outcome: "failed", files: [], tools: [], modelCalls: 0, actions: [], checks: [] };
    expect(attemptLine(item)).toBe("Попытка 2 · codex_cli · a · просили b · не вышло · 3 мин");
    expect(attemptLine({ ...item, requestedModel: "a" })).not.toContain("просили");
  });
});
