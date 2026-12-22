import { expect, it } from "vitest";
import { confirmedCriteria, executorsNow } from "./WorkshopToday";
import { daysLeft } from "./ProjectCard";

it("counts only what the Acceptor confirmed and never invents a percentage", () => {
  expect(confirmedCriteria({ criteria: [{}, {}], lastDecision: { criteria: [{ status: "confirmed" }, { status: "missing" }, { status: "confirmed" }] } })).toBe("Подтверждено условий: 2 из 3");
  expect(confirmedCriteria({ criteria: [{}, {}] })).toBe("Условий приёмки: 2, проверка впереди");
  expect(confirmedCriteria({})).toBeUndefined();
});

it("names who can take an order now, why not, and never turns an unknown quota into a full one", () => {
  const row = (id: string, label: string, usable: boolean, windows?: Array<{ usedPercent?: number }>, reason?: string) => ({ id, label, probe: { installed: true }, availability: { usable, reason }, ledger: { quota: { windows } } });
  expect(executorsNow([row("codex_cli", "Codex", false, [{ usedPercent: 20 }, { usedPercent: 97 }], "квота кончается"), row("claude_code", "Claude", true), row("ollama", "Локальная", true)] as never)).toBe("Codex: квота кончается, остаток квоты 3% · Claude: доступен, квота неизвестна");
  expect(executorsNow([])).toBe("сведений об исполнителях нет");
});

it("counts a project deadline by calendar days", () => {
  const now = new Date(2026, 11, 22, 23, 50);
  expect(["2026-12-22", "2026-12-23", "2026-12-24", "2027-01-02", "2026-12-21", "2026-12-17"].map(date => daysLeft(date, now))).toEqual(["сегодня", "осталось 1 день", "осталось 2 дня", "осталось 11 дней", "прошёл 1 день назад", "прошёл 5 дней назад"]);
});
