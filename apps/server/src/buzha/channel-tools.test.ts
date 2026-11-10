import { describe, expect, it } from "vitest";
import { BuzhaTools, BUZHA_TOOLS, BUZHA_READ_TOOLS } from "./tools";
import type { AgentTask } from "../agent-ops/types";
import { readBrowserInbox } from "./channel-tools";

const task = { agentId: "app:buzha", spec: { actor: "buzha", tools: BUZHA_TOOLS }, attempts: [] } as unknown as AgentTask;
function fixture(account = "buzha.studio@gmail.com", telegramLogin = true) {
  let url = "";
  const calls: string[] = [];
  const tools = new BuzhaTools({ gmail: { inbox: async () => account === "buzha.studio@gmail.com" ? { available: true, account, channel: "gmail", transport: "api", idStrategy: "gmail-message-id", messages: [{ id: "gmail-msg-1", threadId: "thread-1", summary: "Banner request" }] } : { available: false, reason: "account_mismatch", messages: [] } } as any, bridge: async (name, args) => {
    calls.push(name);
    if (name === "browser_sessions") return { sessions: [{ id: "default", profile_directory: "Profile 13", available: true }] };
    if (name === "browser_tab_action") { url = String(args.url); return { action: "created", tab_id: "88" }; }
    if (name === "browser_navigate") { url = String(args.url); return { action: "navigation_started" }; }
    if (name === "browser_snapshot") return { url, readyState: "complete", title: url.includes("mail.google") ? `Inbox - ${account} - Gmail` : "Telegram", text: url.includes("mail.google") ? "Inbox" : telegramLogin ? "Log in to Telegram by QR Code" : "Chats", elements: [] };
    if (name === "browser_find") return { matches: [{ role: "row", tag: "tr", selector: "#message", label: "Client, Banner request, 12:30, Please reply" }] };
    throw new Error(`Unexpected ${name}`);
  }, smsStatus: async () => ({ configured: true }), smsInbox: async () => ({ messages: [{ id: "sms-1", sender: "Client", text: "secret code 123456", receivedAt: "2026-11-07T10:00:00Z" }] }) });
  return { tools, calls };
}

describe("Buzha has explicit work communication tools", () => {
  it("waits for Gmail's account UI after document load without navigating again or baselining a loading page", async () => {
    let navigations = 0, reads = 0;
    const url = "https://mail.google.com/mail/u/0/#inbox";
    const result = await readBrowserInbox("gmail", {
      observe: async () => { navigations++; return { url, observerTabId: "88", title: "Gmail", text: "Загрузка Gmail", readyState: "complete" }; },
      snapshot: async () => { reads++; return { url, title: "Входящие - buzha.studio@gmail.com - Gmail", text: "Client, New request", readyState: "complete" }; },
      find: async () => ({ matches: [{ role: "row", tag: "tr", selector: "#message", label: "Client, New request" }] })
    });
    expect(result.available).toBe(true); expect(result.messages).toHaveLength(1); expect(navigations).toBe(1); expect(reads).toBe(1);
  });
  it("does not call a half-loaded Gmail list an empty available inbox", async () => {
    const result = await readBrowserInbox("gmail", { observe: async () => ({ title: "Gmail - buzha.studio@gmail.com", text: "Входящие", observerTabId: "88" }), find: async () => ({ matches: [] }) });
    expect(result).toMatchObject({ available: false, reason: "inbox_list_unconfirmed" });
  });
  it("reads Gmail via API without touching Profile 13", async () => {
    const f = fixture(); const result = await f.tools.invoke(task, "mail_inbox", {});
    expect(result).toMatchObject({ available: true, account: "buzha.studio@gmail.com", channel: "gmail" });
    expect(result.messages[0]).toMatchObject({ threadId: "thread-1", summary: expect.stringContaining("Banner request") });
    expect(result.messages[0].id).toBe("gmail-msg-1");
    expect(BUZHA_READ_TOOLS).toContain("mail_inbox");
    expect(f.calls).toHaveLength(0);
  });
  it("does not read another Gmail account or call a login screen connected", async () => {
    expect(await fixture("owner@example.com").tools.invoke(task, "mail_inbox", {})).toMatchObject({ available: false, reason: "account_mismatch", messages: [] });
    const previous = process.env.BUZHA_TELEGRAM_ENABLED;
    process.env.BUZHA_TELEGRAM_ENABLED = "1";
    try { expect(await fixture().tools.invoke(task, "telegram_inbox", {})).toMatchObject({ available: false, reason: "external_barrier", messages: [] }); }
    finally { if (previous === undefined) delete process.env.BUZHA_TELEGRAM_ENABLED; else process.env.BUZHA_TELEGRAM_ENABLED = previous; }
  });
  it("Telegram paused by the owner (10.11.2026) answers without touching the browser", async () => {
    const f = fixture();
    expect(await f.tools.invoke(task, "telegram_inbox", {})).toMatchObject({ available: false, reason: "paused_by_owner", messages: [] });
    expect(f.calls).toHaveLength(0);
  });
  it("exposes SMS readiness and independently reobserves SMS instead of ignoring it", async () => {
    const f = fixture(); expect(await f.tools.invoke(task, "sms_status", {})).toEqual({ configured: true });
    const observedTask = { ...task, attempts: [{ n: 1, toolCalls: [{ ok: true, tool: "sms_inbox", arguments: { sender: "Client" } }] }] } as unknown as AgentTask;
    const result = await f.tools.observations(observedTask);
    expect(result.ok).toBe(true); expect(result.content).toContain("sms-1");
  });
  it("keeps the caller tool_scope on the new aliases", async () => {
    const f = fixture(), scoped = { ...task, spec: { ...task.spec, checks: [{ type: "tool_scope", allowed: ["sms_status"] }] } } as AgentTask;
    await expect(f.tools.invoke(scoped, "mail_inbox", {})).rejects.toThrow(/tool_scope/); expect(f.calls).toHaveLength(0);
  });
});
