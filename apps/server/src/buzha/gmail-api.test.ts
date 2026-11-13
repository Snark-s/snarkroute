import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBuzhaGmailApi, mimeHeader } from "./gmail-api";

async function fixture(email = "buzha.studio@gmail.com", sent = false) {
  const dir = await mkdtemp(join(tmpdir(), "snarkroute-gmail-test-"));
  const cred = join(dir, "grant.json");
  await writeFile(cred, JSON.stringify({ client_id: "test-id", client_secret: "test-secret", refresh_token: "test-refresh" }));
  const urls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input); urls.push(url);
    const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } });
    if (url.includes("oauth2.googleapis.com/token")) return json({ access_token: "test-access", expires_in: 3600,
      scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send" });
    if (url.endsWith("/profile")) return json({ emailAddress: email });
    if (url.includes("/messages/send")) return json({ id: "sent1", threadId: "thread1" });
    if (url.includes("/messages?q=")) return json(sent ? { messages: [{ id: "sent1", threadId: "thread1" }] } : { messages: [] });
    if (url.includes("/messages?labelIds=SPAM")) return json({ messages: [{ id: "spamOwner", threadId: "thread2" }, { id: "spamOther", threadId: "thread3" }] });
    if (url.includes("/messages/spamOwner?")) return json({ id: "spamOwner", threadId: "thread2", snippet: "Test", internalDate: "1794250000000",
      payload: { headers: [{ name: "From", value: "Sergei <Sergei.S@Example.com>" }, { name: "Subject", value: "Тест" }] } });
    if (url.includes("/messages/spamOther?")) return json({ id: "spamOther", threadId: "thread3", snippet: "Win", internalDate: "1794250000000",
      payload: { headers: [{ name: "From", value: "Prize <prize@spam.example>" }, { name: "Subject", value: "You won" }] } });
    if (url.includes("/messages?labelIds=INBOX")) return json({ messages: [{ id: "received1", threadId: "thread1" }] });
    if (url.includes("/messages/received1?")) return json({ id: "received1", threadId: "thread1", snippet: "Hello", internalDate: "1794250000000",
      payload: { headers: [{ name: "From", value: "Client <client@example.com>" }, { name: "Subject", value: "Inquiry" }] } });
    if (url.includes("/threads/thread1?")) return json({ id: "thread1", messages: [
      { id: "received1", threadId: "thread1", snippet: "Hello", payload: { headers: [
        { name: "From", value: "Client <client@example.com>" }, { name: "Subject", value: "Inquiry" }, { name: "Message-ID", value: "<source-1@example.com>" }
      ], mimeType: "text/plain", body: { data: Buffer.from("Detailed inquiry", "utf8").toString("base64url") } } },
      { id: "sent1", threadId: "thread1", labelIds: ["SENT"], payload: { headers: [{ name: "From", value: "buzha.studio@gmail.com" }] } }
    ] });
    throw Error("Unexpected request " + url);
  };
  return { api: createBuzhaGmailApi({ credentialPath: cred, fetchImpl }), urls, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

describe("Buzha Gmail API transport", () => {
  it("uses Gmail API and stable message ids without a browser", async () => {
    const f = await fixture();
    try {
      const inbox = await f.api.inbox();
      expect(inbox).toMatchObject({ available: true, transport: "api", account: "buzha.studio@gmail.com", idStrategy: "gmail-message-id" });
      expect(inbox.messages[0]).toMatchObject({ id: "received1", threadId: "thread1" });
      const thread = await f.api.thread("thread1");
      expect(thread.messages[0]).toMatchObject({ bodyText: "Detailed inquiry", from: "Client <client@example.com>" });
      const sent = await f.api.sent("thread1");
      expect(sent.messages.map(m => m.id)).toEqual(["sent1"]);
      expect(f.urls.every(u => !u.includes("browser"))).toBe(true);
    } finally { await f.cleanup(); }
  });
  it("counts a trusted sender's letter filed as spam as received mail, and only lists other spam", async () => {
    const f = await fixture();
    const before = process.env.BUZHA_GMAIL_TRUSTED_SENDERS;
    try {
      delete process.env.BUZHA_GMAIL_TRUSTED_SENDERS;
      const plain = await f.api.inbox();
      expect(plain.messages.map(m => m.id)).toEqual(["received1"]);
      expect((plain.spam as Array<{ id: string; trusted: boolean }>).map(m => [m.id, m.trusted])).toEqual([["spamOwner", false], ["spamOther", false]]);
      process.env.BUZHA_GMAIL_TRUSTED_SENDERS = "someone@else.example; sergei.s@example.com";
      const trusted = await f.api.inbox();
      expect(trusted.messages.map(m => m.id)).toEqual(["received1", "spamOwner"]);
      expect(trusted.messages[1]!.summary).toMatch(/Спам/);
      expect(trusted.messages.map(m => m.trusted)).toEqual([undefined, true]);
    } finally { if (before === undefined) delete process.env.BUZHA_GMAIL_TRUSTED_SENDERS; else process.env.BUZHA_GMAIL_TRUSTED_SENDERS = before; await f.cleanup(); }
  });
  it("encodes a Cyrillic subject so the reply does not arrive as mojibake", () => {
    const encoded = mimeHeader("Re: Тест");
    expect(encoded.startsWith("=?UTF-8?B?") && encoded.endsWith("?=")).toBe(true);
    expect(Buffer.from(encoded.slice(10, -2), "base64").toString("utf8")).toBe("Re: Тест");
    expect(mimeHeader("Re: Inquiry")).toBe("Re: Inquiry");
  });
  it("rejects a grant for any Google identity except Buzha", async () => {
    const f = await fixture("owner@example.com");
    try {
      await expect(f.api.inbox()).rejects.toThrow(/account_mismatch/);
      expect(f.urls.some(u => u.includes("labelIds=INBOX"))).toBe(false);
    } finally { await f.cleanup(); }
  });
  it("refuses another reply when the last message in the thread was sent by Buzha", async () => {
    const f = await fixture("buzha.studio@gmail.com", true);
    try {
      await expect(f.api.reply("thread1", "Thank you", "a".repeat(64))).rejects.toThrow(/thread_already_replied/);
      expect(f.urls.some(u => u.endsWith("/messages/send"))).toBe(false);
    } finally { await f.cleanup(); }
  });
  it("fails closed with an explicit OAuth state when no private grant exists", async () => {
    const api = createBuzhaGmailApi({ credentialPath: join(tmpdir(), "no-such-buzha-grant-" + Date.now() + ".json"),
      fetchImpl: async () => { throw Error("Network must not be called"); } });
    await expect(api.inbox()).rejects.toThrow(/oauth_not_connected/);
  });
});
