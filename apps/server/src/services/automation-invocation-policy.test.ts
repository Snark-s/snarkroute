import { describe, it, expect, vi } from "vitest";
import { QuotaLedger } from "../agent-ops/quota-ledger";
import { opsContext } from "../agent-ops/context";
const state = vi.hoisted(() => ({ ledger: undefined as unknown }));
vi.mock("../agent-ops/ledger-instance", () => ({ sharedQuotaLedgerReady: async () => state.ledger }));
import { assertModelInvocationPolicy } from "./model-routing-policy";

describe("every automatic model turn uses the current shared policy", () => {
  it("checks live subscription windows, pause and fallback without counting its own running slot", async () => {
    const ledger = new QuotaLedger(); state.ledger = ledger;
    ledger.recordQuotaReport("codex_cli", { source: "test provider", windows: [{ id: "five_hour", label: "5h", usedPercent: 69 }, { id: "week", label: "week", usedPercent: 40 }] });
    const automatic = (provider: string) => opsContext.run({ origin: "agent", agentId: "app:secretary" }, () => assertModelInvocationPolicy(provider, "test", {}, "ai.text"));
    const end = ledger.begin("codex_cli");
    await expect(automatic("chatgpt_subscription")).resolves.toBeUndefined();
    await ledger.setAutomationPolicy({ subscriptions: { codex: { weeklyPercent: 30 } } });
    await expect(automatic("chatgpt_subscription")).rejects.toMatchObject({ code: "AUTOMATION_POLICY_DENIED" });
    await ledger.setAutomationPolicy({ subscriptions: { codex: { weeklyPercent: 100, enabled: false } }, localFallbackEnabled: false });
    await expect(automatic("chatgpt_subscription")).rejects.toMatchObject({ code: "AUTOMATION_POLICY_DENIED" });
    await expect(automatic("local_openai")).rejects.toMatchObject({ code: "AUTOMATION_POLICY_DENIED" });
    await expect(assertModelInvocationPolicy("chatgpt_subscription", "test", {}, "ai.text")).resolves.toBeUndefined();
    end();
  });
});
