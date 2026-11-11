import { describe, expect, it, vi } from "vitest";
import { BuzhaTools, BUZHA_TOOLS } from "./tools";
import type { AgentTask } from "../agent-ops/types";
import { BUZHA_EFFECT_KEY } from "../agent-ops/tasks";

describe("Buzha SMS reply action", () => {
  const task = { id: "owner-inbound", agentId: "app:buzha", spec: { actor: "buzha", tools: BUZHA_TOOLS } } as AgentTask;
  it("requires a paired owner before reserving an effect", async () => {
    const effect = vi.fn(async () => ({ execute: true, state: "reserved" }));
    const tools = new BuzhaTools({ smsStatus: async () => ({ ownerNumberConfigured: false }), effect });
    await expect(tools.invoke(task, "sms_reply", { messageId: "x", text: "Hi" })).rejects.toThrow(/не привязан/);
    expect(effect).not.toHaveBeenCalled();
  });
  it("reserves once before sending and blocks replays", async () => {
    const order: string[] = [];
    let reserved = false;
    const smsReply = vi.fn(async (_id: string, _text: string) => { order.push("sms"); return { accepted: true, requestId: "test-id" }; });
    const effect = vi.fn(async (_task, _key, phase) => {
      order.push(String(phase)); if (reserved) return { execute: false, state: "unknown" }; reserved = true; return { execute: true, state: "reserved" };
    });
    const tools = new BuzhaTools({ smsStatus: async () => ({ ownerNumberConfigured: true }), smsReply, effect });
    const result = await tools.invoke(task, "sms_reply", { messageId: "owner-msg", text: "Привет!" });
    expect(result.accepted).toBe(true);
    expect(result.effectKey).toMatch(/^smsreply:/);
    // The real effect journal must accept this key: with a mocked journal the refusal went unnoticed until a live SMS.
    expect(BUZHA_EFFECT_KEY.test(result.effectKey)).toBe(true);
    expect(BUZHA_EFFECT_KEY.test("gmail:reply:" + "a".repeat(64))).toBe(true);
    expect(BUZHA_EFFECT_KEY.test("other:" + "a".repeat(64))).toBe(false);
    expect(order).toEqual(["begin", "sms"]);
    await expect(tools.invoke(task, "sms_reply", { messageId: "owner-msg", text: "Привет!" })).rejects.toThrow(/Повтор SMS запрещён/);
    expect(smsReply).toHaveBeenCalledTimes(1);
  });
});
