import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBuzhaGmailApi } from "./gmail-api";

const OWNER = "owner@example.com", ALIAS = "alias@example.org";
function setup(account: string, sentAlready = false) {
  const dir = mkdtempSync(join(tmpdir(), "gmail-")), credentialPath = join(dir, "grant.json");
  writeFileSync(credentialPath, JSON.stringify({ client_id: "test", client_secret: "test", refresh_token: "test" }));
  const requests: { url: string; method: string; body?: any }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ url: String(url), method: init?.method ?? "GET", body });
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
    if (String(url).includes("oauth2")) return json({ access_token: "a", expires_in: 3600, scope: "https://www.googleapis.com/auth/gmail.modify" });
    if (String(url).endsWith("/profile")) return json({ emailAddress: account });
    if (String(url).includes("rfc822msgid")) return json(sentAlready ? { messages: [{ id: "old", threadId: "t-old" }] } : {});
    if (String(url).endsWith("/drafts")) return json({ id: "r1", message: { id: "new1", threadId: "t1" } });
    if (String(url).endsWith("/messages/send")) return json({ id: "new1", threadId: "t1" });
    if (String(url).includes("/modify")) return json({});
    if (String(url).includes("/messages/new1")) return json({ id: "new1", threadId: "t1", labelIds: ["SENT", "Label_7"], payload: { headers: [{ name: "From", value: ALIAS }] } });
    return json({});
  }) as unknown as typeof fetch;
  return { api: createBuzhaGmailApi({ fetchImpl, credentialPath, account: OWNER, messageIdDomain: "kozintcev.art" }), requests };
}
const key = "b".repeat(64);

describe("Gmail API for the owner's mailbox", () => {
  it("refuses a grant of another account", async () => {
    await expect(setup("someone-else@example.com").api.account()).rejects.toThrow(/account_mismatch/);
  });
  it("sends a new letter with its own Message-ID, labels it and verifies SENT", async () => {
    const { api, requests } = setup(OWNER);
    const result = await api.sendNew({ from: ALIAS, to: "Info <info@a.ru>", subject: "Предложение", text: "Текст", key, labelIds: ["Label_7"] });
    expect(result).toMatchObject({ sent: true, id: "new1", verified: true, labelled: true, actualFrom: ALIAS, messageId: `<outreach-${key}@kozintcev.art>` });
    const raw = Buffer.from(requests.find(r => r.url.endsWith("/messages/send"))!.body.raw, "base64url").toString("utf8");
    expect(raw).toContain("To: info@a.ru"); expect(raw).toContain("From: " + ALIAS); expect(raw).toContain("=?UTF-8?B?");
    expect(requests.find(r => r.url.includes("/modify"))!.body).toEqual({ addLabelIds: ["Label_7"] });
  });
  it("does not send twice for the same key", async () => {
    const { api, requests } = setup(OWNER, true);
    expect(await api.sendNew({ from: OWNER, to: "info@a.ru", subject: "s", text: "t", key })).toMatchObject({ alreadySent: true, id: "old" });
    expect(requests.some(r => r.url.endsWith("/messages/send"))).toBe(false);
  });
  it("puts a letter into Drafts with the label and never sends it", async () => {
    const { api, requests } = setup(OWNER);
    expect(await api.createDraft({ from: OWNER, to: "info@a.ru", subject: "Предложение", text: "Текст", key, labelIds: ["Label_7"] })).toMatchObject({ drafted: true, draftId: "r1", messageGmailId: "new1", labelled: true });
    expect(requests.some(r => r.url.endsWith("/messages/send"))).toBe(false);
    expect(Buffer.from(requests.find(r => r.url.endsWith("/drafts"))!.body.message.raw, "base64url").toString("utf8")).toContain("To: info@a.ru");
  });
});
