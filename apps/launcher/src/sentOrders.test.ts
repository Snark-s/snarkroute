import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readSentOrders, rememberOrder } from "./sentOrders";

const store = new Map<string, string>();
beforeEach(() => { store.clear(); vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } }); });
afterEach(() => { vi.unstubAllGlobals(); });
const order = (n: number) => ({ taskId: `t-${n}`, at: new Date(n * 1000).toISOString(), text: `Поручение ${n}` });

it("keeps the last twenty orders, newest first, one row per task", () => {
  for (let n = 1; n <= 23; n++) rememberOrder(order(n));
  rememberOrder({ ...order(20), text: "Повтор" });
  const saved = readSentOrders();
  expect(saved).toHaveLength(20);
  expect(saved.slice(0, 2).map(item => [item.taskId, item.text])).toEqual([["t-20", "Повтор"], ["t-23", "Поручение 23"]]);
});
it("survives a damaged or forbidden storage", () => {
  store.set("snarkroute.workshop.sent", '[null,{"taskId":1},{"taskId":"t-1","text":"ok","at":"никогда"}]');
  expect(readSentOrders()).toEqual([]);
  store.set("snarkroute.workshop.sent", "{");
  expect(readSentOrders()).toEqual([]);
  vi.stubGlobal("localStorage", { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } });
  expect(rememberOrder(order(1))).toHaveLength(1);
});
