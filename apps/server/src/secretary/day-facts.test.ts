import { describe, expect, it } from "vitest";
import { dayFactLines, dayFacts, idleCause } from "./day-facts";
import type { AgentTask } from "../agent-ops/types";

const NOW = Date.parse("2026-11-13T06:00:00Z");
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const task = (id: string, state: AgentTask["state"], hours: number, over: Partial<AgentTask> = {}) =>
  ({ id, title: `Задача ${id}`, state, agentId: "app:buzha", reason: "", updatedAt: ago(hours), finishedAt: ago(hours), spec: { goal: id }, ...over }) as AgentTask;

describe("the morning digest says what was really done and why the rest stands", () => {
  it("counts only accepted results of the last day and names their goal", () => {
    const facts = dayFacts([task("a", "verified", 2, { spec: { goal: "a", goalId: "g4" } } as never), task("b", "verified", 30), task("c", "failed", 5), task("o", "verified", 1, { agentId: "owner" })], NOW);
    expect(facts.accepted.map(t => t.id)).toEqual(["o", "a"]);
    expect(facts.acceptedWithoutOwner).toBe(1);
    const lines = dayFactLines(facts, id => id === "g4" ? "4. Профиль Бужи на FL.ru" : undefined);
    expect(lines[0]).toBe("За сутки принято Приёмщиком: 2 (без тебя — 1), не удалось: 1.");
    expect(lines).toContain("  ✓ Задача a → 4. Профиль Бужи на FL.ru");
  });

  it("groups waiting tasks by their real cause, with the oldest one", () => {
    const facts = dayFacts([
      task("q1", "waiting_executor", 3, { reason: "Ждёт исполнителя: Codex: достигнут резерв владельца (5 ч: расход 100%)" }),
      task("q2", "waiting_executor", 30, { reason: "Claude: лимит подписки исчерпан" }),
      task("r", "awaiting_verification", 1, { reason: "Проверяющая модель (strong) ожидается: Codex…" }),
      task("b", "blocked", 2, { reason: "Нужно ваше решение", ownerReason: "owner_decision" }),
      task("run", "running", 1)], NOW);
    expect(facts.idle[0]).toMatchObject({ cause: "ждут открытия подписок (Codex/Claude)", count: 2, oldestHours: 30, example: "Задача q2" });
    expect(facts.idle.map(g => g.cause)).toEqual(expect.arrayContaining(["ждут проверяющую модель", "вопрос владельцу"]));
    expect(facts.idleOver24h).toBe(1);
    expect(dayFactLines(facts, () => undefined)).toContain("Без движения больше суток: 1.");
  });

  it("keeps technical blocks out of the owner queue", () => {
    expect(idleCause(task("gpu", "blocked", 2, { reason: "GPU" }))).toBe("ждут видеокарту или память");
  });

  it("an unknown reason is shown as it is, shortened", () => {
    expect(idleCause({ state: "waiting_executor", reason: "Ждёт приёмки подзадач: t-1" })).toBe("ждут свои подзадачи");
    expect(idleCause({ state: "queued", reason: "Поставлена в очередь" })).toBe("Поставлена в очередь");
  });
});
