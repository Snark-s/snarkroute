import { describe, expect, it } from "vitest";
import { readProviderBalances } from "./provider-balances";

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const env = { OPENROUTER_API_KEY: "or-key", POLZA_AI_API_KEY: "polza-key", KIE_API_KEY: "kie-key", OPENAI_API_KEY: "oa-key" };

describe("provider balances", () => {
  it("reads each provider's own balance endpoint with its own key", async () => {
    const seen: Array<[string, string]> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen.push([String(url), String((init?.headers as Record<string, string>).Authorization)]);
      if (String(url).includes("openrouter.ai")) return reply({ data: { total_credits: 80, total_usage: 79.5 } });
      if (String(url).includes("polza.ai")) return reply({ amount: "131.33712816", available: "131.33712816" });
      return reply({ code: 200, msg: "success", data: -1.55 });
    }) as unknown as typeof fetch;
    const balances = await readProviderBalances({ fetchImpl, env, now: () => 0 });
    const by = Object.fromEntries(balances.map(balance => [balance.id, balance]));
    expect(by.openrouter).toMatchObject({ state: "ok", amount: 0.5, currency: "USD" });
    expect(by.polza).toMatchObject({ state: "ok", amount: 131.34, currency: "RUB" });
    expect(by.kie).toMatchObject({ state: "ok", amount: -1.55, currency: "credits" });
    expect(seen).toEqual(expect.arrayContaining([["https://openrouter.ai/api/v1/credits", "Bearer or-key"], ["https://polza.ai/api/v1/balance", "Bearer polza-key"], ["https://api.kie.ai/api/v1/chat/credit", "Bearer kie-key"]]));
    expect(seen).toHaveLength(3);
  });
  it("never guesses: no key, no balance API and a failed read are three different states", async () => {
    const fetchImpl = (async () => reply({ error: "nope" }, 401)) as unknown as typeof fetch;
    const balances = await readProviderBalances({ fetchImpl, env: { OPENROUTER_API_KEY: "bad", OPENAI_API_KEY: "oa" }, now: () => 0 });
    const by = Object.fromEntries(balances.map(balance => [balance.id, balance]));
    expect(by.openrouter).toMatchObject({ state: "error", configured: true }); expect(by.openrouter.amount).toBeUndefined();
    expect(by.openrouter.detail).toContain("HTTP 401"); expect(JSON.stringify(balances)).not.toContain("bad");
    expect(by.openai).toMatchObject({ state: "not_reported", configured: true });
    expect(by.polza).toMatchObject({ state: "not_configured", configured: false });
  });
  it("a reply without a number is an error, not zero", async () => {
    const fetchImpl = (async () => reply({ data: {} })) as unknown as typeof fetch;
    const balances = await readProviderBalances({ fetchImpl, env: { OPENROUTER_API_KEY: "k" }, now: () => 0 });
    expect(balances.find(balance => balance.id === "openrouter")).toMatchObject({ state: "error" });
  });
});
