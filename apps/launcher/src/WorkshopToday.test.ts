import { expect, it } from "vitest";
import { confirmedCriteria } from "./WorkshopToday";

it("counts only what the Acceptor confirmed and never invents a percentage", () => {
  expect(confirmedCriteria({ criteria: [{}, {}], lastDecision: { criteria: [{ status: "confirmed" }, { status: "missing" }, { status: "confirmed" }] } })).toBe("Подтверждено условий: 2 из 3");
  expect(confirmedCriteria({ criteria: [{}, {}] })).toBe("Условий приёмки: 2, проверка впереди");
  expect(confirmedCriteria({})).toBeUndefined();
});
