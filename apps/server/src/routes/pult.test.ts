import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerPultRoutes } from "./pult";

function build(owner: boolean) {
  const calls: unknown[] = [], app = Fastify();
  registerPultRoutes(app, { isOwner: async () => owner, amend: async (...args) => { calls.push(args); return { questions: [], pending: 0, checkedAt: "" }; },
    service: { status: async () => ({ enabled: true, url: "https://example.test/" }), link: async () => { calls.push("link"); return "secret"; }, enable: async () => { calls.push("enable"); return "secret"; }, disable: async () => { calls.push("disable"); } } });
  return { app, calls };
}
describe("маршруты пульта", () => {
  it("агенту и анониму не отвечают ничего и ничего не делают", async () => {
    const { app, calls } = build(false);
    for (const request of [{ method: "GET", url: "/api/workshop/pult" }, { method: "POST", url: "/api/workshop/pult", payload: { action: "link" } }, { method: "PUT", url: "/api/workshop/pult/money-limit", payload: { answer: "500 руб в день", expected: "" } }] as const) {
      const reply = await app.inject(request); expect(reply.statusCode).toBe(401); expect(reply.body).not.toContain("secret");
    }
    expect(calls).toEqual([]); await app.close();
  });
  it("обычное чтение не выдаёт ссылку, она приходит только по действию", async () => {
    const { app } = build(true);
    expect((await app.inject({ url: "/api/workshop/pult" })).body).not.toContain("secret");
    expect((await app.inject({ method: "POST", url: "/api/workshop/pult", payload: { action: "link" } })).json()).toMatchObject({ link: "secret" });
    await app.close();
  });
  it("лимит меняет только ячейку №41 и только понятным ответом", async () => {
    const { app, calls } = build(true), put = (payload: object) => app.inject({ method: "PUT", url: "/api/workshop/pult/money-limit", payload });
    expect((await put({ answer: "много", expected: "" })).statusCode).toBe(400);
    expect((await put({ answer: "700 руб на 2 дня", expected: "500р на два дня" })).statusCode).toBe(200);
    expect(calls).toEqual([["41", "700 руб на 2 дня", "500р на два дня"]]); await app.close();
  });
});
