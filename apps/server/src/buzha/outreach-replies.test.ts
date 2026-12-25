import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBuzhaGmailApi } from "./gmail-api";
import { createPartnerOutreach, OWNER_GMAIL } from "./partner-outreach";
import { createOutreachBridge, REPLY_CHECK_MS } from "./outreach-bridge";

// Owner, 25.12.2026: «такие ответы не отправляй, не показав мне». A reply to a partner is only ever a draft.
const OWNER = OWNER_GMAIL, PARTNER = "Partner <partner@studio.example>";
const NOW = new Date("2026-12-25T10:00:00Z");
const reply = "Здравствуйте! Спасибо за ответ и за интерес к пространственной драматургии. Пришлю подборку работ для купола и архитектуры, а если удобно — созвонимся на следующей неделе и обсудим ваш весенний проект. Портфолио: https://kozintcev.art/\nСергей Козинцев";
type M = { id: string; threadId: string; from: string; subject: string; messageId: string; snippet: string; labels: string[]; receivedAt?: string };
const own = (id: string, at = "2026-12-18T09:00:00Z"): M => ({ id, threadId: "th1", from: OWNER, subject: "Co-creating immersive environments", messageId: `<${id}@x>`, snippet: "Hello", labels: ["SENT", "Label_7"], receivedAt: at });
const theirs = (id: string, at = "2026-12-20T09:00:00Z"): M => ({ id, threadId: "th1", from: PARTNER, subject: "Re: Co-creating immersive environments", messageId: `<${id}@studio>`, snippet: "Thank you, could you send examples?", labels: ["INBOX"], receivedAt: at });

function fakeGmail(thread: M[]) {
  const drafts: unknown[] = [];
  const gmail = {
    account: async () => OWNER, labels: async () => [{ id: "Label_7", name: "Партнёры / исходящие предложения" }], sendAs: async () => [OWNER],
    search: async (q: string, _l?: number, labelIds: string[] = []) => ({ messages: labelIds.length && !q ? [{ ...own("m1"), at: "2026-12-18T09:00:00Z", to: PARTNER }] : [], complete: true }),
    thread: async (id: string) => ({ threadId: id, messages: thread, complete: true }),
    sendNew: async () => { throw new Error("send must not be called"); }, createDraft: async () => { throw new Error("new letter draft must not be called"); }, addLabels: async () => true,
    createDraftReply: async (input: unknown) => { drafts.push(input); return { drafted: true, alreadyDrafted: false, draftId: "d1", messageGmailId: "g1", threadId: "th1", to: "partner@studio.example", note: "черновик" }; }
  };
  return { gmail: gmail as never, drafts };
}
const ledger = () => join(mkdtempSync(join(tmpdir(), "replies-")), "a.json");
const BRIDGE = { executor: "chatgpt_bridge" };

describe("partner answers wait for the owner; replies are drafts only", () => {
  it("status lists an answer as pending while the last real letter is the partner's, and marks a draft", async () => {
    const pending = await createPartnerOutreach({ gmail: fakeGmail([own("m1"), theirs("r1")]).gmail, ledgerFile: ledger(), now: () => NOW, mode: () => "scheduled" }).status();
    expect(pending.pendingReplies).toMatchObject([{ threadId: "th1", id: "r1", hasDraft: false }]);
    const drafted = await createPartnerOutreach({ gmail: fakeGmail([own("m1"), theirs("r1"), { ...own("d1"), labels: ["DRAFT"] }]).gmail, ledgerFile: ledger(), now: () => NOW, mode: () => "scheduled" }).status();
    expect(drafted.pendingReplies).toMatchObject([{ id: "r1", hasDraft: true }]);
    const answered = await createPartnerOutreach({ gmail: fakeGmail([own("m1"), theirs("r1"), own("m2", "2026-12-21T09:00:00Z")]).gmail, ledgerFile: ledger(), now: () => NOW, mode: () => "scheduled" }).status();
    expect(answered.pendingReplies).toEqual([]); // the owner already answered himself
  });

  it("creates a draft in the thread, never a sent letter, and refuses what the owner must decide", async () => {
    const f = fakeGmail([own("m1"), theirs("r1")]);
    const outreach = createPartnerOutreach({ gmail: f.gmail, ledgerFile: ledger(), now: () => NOW });
    const result = await outreach.draftReply({ threadId: "th1", text: reply }, BRIDGE);
    expect(result).toMatchObject({ drafted: true, repliesTo: { from: PARTNER } });
    expect(f.drafts).toMatchObject([{ threadId: "th1", from: OWNER, labelIds: ["Label_7"] }]);
    await expect(outreach.draftReply({ threadId: "th1", text: reply }, { executor: "buzha_free" })).rejects.toThrow("weak_writer");
    await expect(outreach.draftReply({ threadId: "th1", text: reply.replace("Пришлю", "Предлагаю лицензию на «Колыбельную» и пришлю") }, BRIDGE)).rejects.toThrow("work_offer_needs_owner");
    await expect(createPartnerOutreach({ gmail: fakeGmail([own("m1"), theirs("r1"), own("m2")]).gmail, ledgerFile: ledger(), now: () => NOW }).draftReply({ threadId: "th1", text: reply }, BRIDGE)).rejects.toThrow("already_answered");
    await expect(createPartnerOutreach({ gmail: fakeGmail([theirs("r1")]).gmail, ledgerFile: ledger(), now: () => NOW }).draftReply({ threadId: "th1", text: reply }, BRIDGE)).rejects.toThrow("not_outreach_thread");
    await expect(createPartnerOutreach({ gmail: fakeGmail([own("m1"), theirs("r1"), { ...own("d1"), labels: ["DRAFT"] }]).gmail, ledgerFile: ledger(), now: () => NOW }).draftReply({ threadId: "th1", text: reply }, BRIDGE)).rejects.toThrow("draft_exists");
  });

  it("the bridge tells the owner about a draft once; a stale answer is told once, and threads are read at most every 6 hours", async () => {
    const dir = mkdtempSync(join(tmpdir(), "replies-bridge-"));
    let at = NOW; const notes: string[] = [];
    const f = fakeGmail([own("m1"), theirs("r1")]);
    const outreach = createPartnerOutreach({ gmail: f.gmail, ledgerFile: join(dir, "a.json"), now: () => at });
    const bridge = createOutreachBridge({ tasks: () => [], now: () => at, stateFile: join(dir, "s.json"), reportDir: dir, cancel: async () => {}, outreach: () => outreach, notify: async subject => { notes.push(subject); } });
    expect(await bridge.watchReplies()).toEqual({ alerted: ["th1"] }); // 20.12 → 25.12: more than three days
    expect(notes).toEqual(["Ответы партнёров ждут тебя: 1"]);
    expect(await bridge.watchReplies()).toEqual({ skipped: "recent" });
    at = new Date(NOW.getTime() + REPLY_CHECK_MS);
    expect(await bridge.watchReplies()).toEqual({ alerted: [] }); // already told
    at = new Date(NOW.getTime() + 3_600_000); // the next day's working hours are not needed: same Moscow day, 14:00
    await bridge.claim("mcp:snarkbridge-chatgpt");
    const draft = await bridge.replyDraft("mcp:snarkbridge-chatgpt", { threadId: "th1", text: reply, model: "GPT" });
    expect(draft).toMatchObject({ drafted: true, threadId: "th1" });
    expect(notes[1]).toContain("черновик готов");
    expect(notes).toHaveLength(2);
    expect((await bridge.claim("mcp:snarkbridge-chatgpt")).instructions).toContain("outreach_reply_draft {threadId,text,model}");
  });

  it("Gmail: the draft goes into the same thread with In-Reply-To; a thread the owner answered last is refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gmail-reply-")), credentialPath = join(dir, "grant.json");
    writeFileSync(credentialPath, JSON.stringify({ client_id: "t", client_secret: "t", refresh_token: "t" }));
    const message = (id: string, from: string, subject: string, labels: string[]) => ({ id, threadId: "th1", labelIds: labels, payload: { headers: [{ name: "From", value: from }, { name: "Subject", value: subject }, { name: "Message-ID", value: `<${id}@mail>` }] } });
    let messages = [message("m1", OWNER, "Hello", ["SENT"]), message("r1", PARTNER, "Re: Hello", ["INBOX"])];
    const posts: { url: string; body: any }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
      if (String(url).includes("oauth2")) return json({ access_token: "a", expires_in: 3600 });
      if (String(url).endsWith("/profile")) return json({ emailAddress: OWNER });
      if (String(url).includes("/threads/")) return json({ id: "th1", messages });
      if (String(url).includes("rfc822msgid")) return json({});
      if (init?.method === "POST") { posts.push({ url: String(url), body: JSON.parse(String(init.body)) }); return json(String(url).endsWith("/drafts") ? { id: "d1", message: { id: "g1", threadId: "th1" } } : {}); }
      return json({});
    }) as unknown as typeof fetch;
    const api = createBuzhaGmailApi({ fetchImpl, credentialPath, account: OWNER, messageIdDomain: "kozintcev.art" });
    const result = await api.createDraftReply({ threadId: "th1", from: OWNER, own: [OWNER], text: "Спасибо!\nСергей Козинцев", key: "c".repeat(64), labelIds: ["Label_7"] });
    expect(result).toMatchObject({ drafted: true, threadId: "th1", to: "partner@studio.example" });
    const draft = posts.find(p => p.url.endsWith("/drafts"))!;
    expect(draft.body.message.threadId).toBe("th1");
    const raw = Buffer.from(draft.body.message.raw, "base64url").toString("utf8");
    expect(raw).toContain("In-Reply-To: <r1@mail>");
    expect(raw).toContain("To: partner@studio.example");
    expect(posts.some(p => p.url.endsWith("/messages/send"))).toBe(false);
    messages = [...messages, message("m2", OWNER, "Re: Hello", ["SENT"])];
    await expect(api.createDraftReply({ threadId: "th1", from: OWNER, own: [OWNER], text: "Ещё раз", key: "d".repeat(64) })).rejects.toThrow("thread_already_replied");
  });
});
