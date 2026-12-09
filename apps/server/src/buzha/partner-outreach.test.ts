import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPartnerOutreach, isSigned, speaksOfHimselfInThirdPerson, OUTREACH_TOOLS, OUTREACH_WRITERS, moscowDay, partnerOutreachPrompt, outreachMode } from "./partner-outreach";
import { partnerOutreachContract, partnerOutreachJob, PARTNER_OUTREACH_TASK_TOOLS } from "./partner-outreach-schedule";
import { BuzhaTools, BUZHA_TOOLS } from "./tools";
import { normalizeSpec } from "../agent-ops/tasks";
import type { AgentTask, TaskSpec } from "../agent-ops/types";

const NOW = new Date("2026-11-28T10:00:00Z"); // 13:00 МСК
const letter = "Здравствуйте! Предлагаю усилить ваши выставочные стенды интерактивной проекцией, которая удерживает гостей дольше. " +
  "Видел ваш стенд на Иннопроме с медиафасадом — сильная работа. Я делал «Сияющую шляпу» для EXPO 2025 в Осаке и «Чудо света» в Петропавловской крепости, " +
  "где световые инсталляции собирали тысячи зрителей за вечер. Буду рад обсудить совместный проект или подключиться к вашему ближайшему тендеру как подрядчик по медиаконтенту. " +
  "Свяжите меня, пожалуйста, с продюсером. Портфолио: https://kozintcev.art/ С уважением, Сергей Козинцев";

type Msg = { id: string; threadId: string; at?: string; from: string; to: string; subject: string; messageId: string; snippet: string; labels: string[] };
function fakeGmail(options: { labelled?: Msg[]; sentToday?: Msg[]; bounces?: Msg[]; mailbox?: Msg[]; sendFails?: boolean } = {}) {
  const calls: string[] = [];
  const result = (messages: Msg[] = []) => ({ account: "sirano.d.bergerac@gmail.com", query: "", observedAt: NOW.toISOString(), messages, complete: true });
  const gmail = {
    account: async () => "sirano.d.bergerac@gmail.com",
    labels: async () => [{ id: "Label_7", name: "Партнёры/исходящие предложения" }],
    sendAs: async () => ["sirano.d.bergerac@gmail.com", "sirano@hiero.ru"],
    thread: async (id: string) => ({ threadId: id, messages: [{ id: "r1", threadId: id, from: "Producer <hello@studio-a.ru>", subject: "Re: предложение", receivedAt: NOW.toISOString(), snippet: "Интересно" }] }),
    search: async (q: string, _limit?: number, labelIds: string[] = []) => {
      calls.push(`search:${q}|${labelIds.join(",")}`);
      if (q.startsWith("in:sent after:")) return result(options.sentToday);
      if (labelIds.length) return result(options.labelled);
      if (q.startsWith("from:mailer-daemon")) return result(options.bounces);
      return result(options.mailbox);
    },
    addLabels: async (id: string, labels: string[]) => { calls.push(`label:${id}:${labels.join(",")}`); return true; },
    createDraft: async (input: { to: string; key: string; labelIds?: string[] }) => { calls.push(`draft:${input.to}:${input.labelIds?.join(",")}`); if (options.sendFails) throw new Error("gmail_http_500"); return { drafted: true, alreadyDrafted: false, draftId: "d-" + input.to, messageGmailId: "m-" + input.to, threadId: "t-" + input.to, messageId: "<x>", labelled: true }; },
    sendNew: async (input: { to: string; key: string; labelIds?: string[] }) => {
      calls.push(`send:${input.to}:${input.labelIds?.join(",")}`);
      if (options.sendFails) throw new Error("gmail_http_500");
      return { sent: true, alreadySent: false, id: "g-" + input.to, threadId: "t-" + input.to, messageId: "<x>", verified: true, labelled: true };
    }
  };
  return { gmail: gmail as never, calls };
}
const msg = (to: string, at = "2026-11-20T09:00:00Z"): Msg => ({ id: "m-" + to, threadId: "th-" + to, at, from: "sirano.d.bergerac@gmail.com", to, subject: "Предложение", messageId: "", snippet: "", labels: ["SENT", "Label_7"] });
const STRONG = { executor: "buzha_codex", model: "gpt-5.5" };
const ledger = () => join(mkdtempSync(join(tmpdir(), "outreach-")), "attempts.json");

describe("partner outreach rules held in code", () => {
  it("reads the day: limit left, contacted company domains, replies and the bounce pause", async () => {
    const { gmail } = fakeGmail({ labelled: [msg("hello@studio-a.ru", "2026-11-22T09:00:00Z"), msg("ivan@gmail.com")], sentToday: [msg("x@b.ru", NOW.toISOString())] });
    const status = await createPartnerOutreach({ gmail, ledgerFile: ledger(), now: () => NOW, mode: () => "send" }).status();
    expect(status.moscowDay).toBe("2026-11-28");
    expect(status.remainingToday).toBe(2);
    expect(status.contactedDomains).toEqual(["studio-a.ru"]); // gmail.com is a public mail domain, not a company
    expect(status.replies[0].from).toContain("studio-a.ru");
    expect(status.pausedForBounces).toBe(false);
    const paused = await createPartnerOutreach({ gmail: fakeGmail({ bounces: [msg("a@a.ru"), msg("b@b.ru")] }).gmail, ledgerFile: ledger(), now: () => NOW, mode: () => "send" }).status();
    expect(paused.pausedForBounces).toBe(true);
    expect(paused.remainingToday).toBe(0);
  });

  it("sends one labelled letter after the journal reservation, and records it", async () => {
    const { gmail, calls } = fakeGmail();
    const order: string[] = [];
    const outreach = createPartnerOutreach({ gmail, ledgerFile: ledger(), now: () => NOW, mode: () => "send" });
    const sent = await outreach.send({ to: "Info <info@expo-studio.ru>", subject: "Медиаконтент для стендов", text: letter }, async () => { order.push("reserve"); return true; }, STRONG);
    expect((sent as { id?: string }).id).toBe("g-info@expo-studio.ru");
    expect(calls).toContain("send:info@expo-studio.ru:Label_7");
    expect(order).toEqual(["reserve"]);
    expect((await outreach.status()).attemptsToday).toMatchObject([{ to: "info@expo-studio.ru", state: "sent", gmailId: "g-info@expo-studio.ru" }]);
  });

  it("refuses duplicates, a fourth attempt, foreign From and an unsigned letter before reserving anything", async () => {
    let reserved = 0; const reserve = async () => { reserved++; return true; };
    const seen = createPartnerOutreach({ gmail: fakeGmail({ labelled: [msg("hello@studio-a.ru")] }).gmail, ledgerFile: ledger(), now: () => NOW, mode: () => "send" });
    await expect(seen.send({ to: "sales@studio-a.ru", subject: "Тема", text: letter }, reserve, STRONG)).rejects.toThrow(/already_contacted/);
    const inbox = createPartnerOutreach({ gmail: fakeGmail({ mailbox: [msg("old@agency.ru")] }).gmail, ledgerFile: ledger(), now: () => NOW, mode: () => "send" });
    await expect(inbox.send({ to: "new@agency.ru", subject: "Тема", text: letter }, reserve, STRONG)).rejects.toThrow(/already_in_mailbox/);
    const full = createPartnerOutreach({ gmail: fakeGmail({ sentToday: [msg("a@a.ru"), msg("b@b.ru"), msg("c@c.ru")] }).gmail, ledgerFile: ledger(), now: () => NOW, mode: () => "send" });
    await expect(full.send({ to: "d@d.ru", subject: "Тема", text: letter }, reserve, STRONG)).rejects.toThrow(/daily_limit/);
    const free = createPartnerOutreach({ gmail: fakeGmail().gmail, ledgerFile: ledger(), now: () => NOW, mode: () => "send" });
    await expect(free.send({ to: "d@d.ru", subject: "Тема", text: letter, from: "other@mail.ru" }, reserve, STRONG)).rejects.toThrow(/bad_from/);
    await expect(free.send({ to: "d@d.ru", subject: "Тема", text: letter.replace("Сергей Козинцев", "") }, reserve, STRONG)).rejects.toThrow(/missing_signature/);
    await expect(free.send({ to: "noreply@d.ru", subject: "Тема", text: letter }, reserve, STRONG)).rejects.toThrow(/bad_recipient/);
    await expect(free.send({ to: "d@d.ru", subject: "Тема", text: "Коротко. https://kozintcev.art/ Сергей Козинцев" }, reserve, STRONG)).rejects.toThrow(/bad_length/);
    // The two letters the free model actually sent on 28.11.2026.
    const korean = letter.replace("интерактивной проекцией", "멀титач-стенами");
    await expect(free.send({ to: "d@d.ru", subject: "Тема", text: korean }, reserve, STRONG)).rejects.toThrow(/foreign_script/);
    const third = letter.replace("Я делал", "Сергей Козинцев делал");
    await expect(free.send({ to: "d@d.ru", subject: "Тема", text: third }, reserve, STRONG)).rejects.toThrow(/third_person/);
    await expect(free.send({ to: "d@d.ru", subject: "Полный цикл — партнёрство с Сергеем Козинцевым", text: letter }, reserve, STRONG)).rejects.toThrow(/third_person/);
    expect(reserved).toBe(0);
  });

  it("03.12.2026: the owner introduces himself in the first person; the third person stays refused", async () => {
    const intro = letter.replace("Здравствуйте! ", "Здравствуйте! Меня зовут Сергей Козинцев, я независимый художник и режиссёр мультимедиа. ");
    const outreach = createPartnerOutreach({ gmail: fakeGmail().gmail, ledgerFile: ledger(), now: () => NOW, mode: () => "draft" });
    expect(await outreach.send({ to: "hello@pitch.ru", subject: "Мультимедийный контент для музейных пространств", text: intro }, async () => true, STRONG)).toMatchObject({ drafted: true });
    const end = " Я делал шоу.\n\nПортфолио: https://kozintcev.art/\nСергей Козинцев";
    for (const fine of ["Я — Сергей Козинцев, художник.", "Вам пишет Сергей Козинцев.", "Меня зовут Сергей.", "Здравствуйте, Сергей!", "My name is Sergey Kozintcev.", "I'm Sergey Kozintsev, an artist."])
      expect([fine, speaksOfHimselfInThirdPerson(fine + end)]).toEqual([fine, false]);
    for (const signature of ["С уважением,\nСергей Козинцев\nhttps://kozintcev.art/\n+7 900 000-00-00", "Сергей Козинцев, режиссёр мультимедиа\nkozintcev.art", "Best regards,\nSergey Kozintcev"])
      expect([signature, speaksOfHimselfInThirdPerson("Меня зовут Сергей Козинцев. Я делал шоу.\n\n" + signature), isSigned("Текст.\n" + signature)]).toEqual([signature, false, true]);
    for (const wrong of ["Меня зовут Сергей Козинцев. Сергей делал шоу.", "Сергей Козинцев создаёт медиафасады.", "Предлагаю проекты Сергея.", "Буду рад сотрудничеству с Козинцевым.", "Здравствуйте, Сергей Козинцев предлагает контент.", "Sergey creates shows."])
      expect([wrong, speaksOfHimselfInThirdPerson(wrong + end)]).toEqual([wrong, true]);
    await expect(outreach.send({ to: "d@d.ru", subject: "Тема", text: intro.replace(" С уважением, Сергей Козинцев", "") }, async () => true, STRONG)).rejects.toThrow(/missing_signature/);
  });
  it("a letter is checked without reading reply threads; an unread thread is reported, not hidden", async () => {
    const { gmail } = fakeGmail({ labelled: [msg("hello@studio-a.ru", "2026-11-22T09:00:00Z")] });
    let threads = 0; (gmail as { thread: unknown }).thread = async () => { threads++; throw new Error("gmail_http_403_rateLimitExceeded"); };
    const outreach = createPartnerOutreach({ gmail, ledgerFile: ledger(), now: () => NOW, mode: () => "draft" });
    await outreach.send({ to: "d@d.ru", subject: "Тема", text: letter }, async () => true, STRONG);
    expect(threads).toBe(0);
    expect(await outreach.journal()).toMatchObject({ remainingToday: 2, attemptsToday: [{ to: "d@d.ru", state: "drafted" }] });
    const status = await outreach.status();
    expect(status.repliesComplete).toBe(false);
    expect(status.repliesNote).toContain("1 из 1");
  });
  it("an unknown result counts toward the limit and is never retried by the tool", async () => {
    const file = ledger();
    const failing = createPartnerOutreach({ gmail: fakeGmail({ sendFails: true }).gmail, ledgerFile: file, now: () => NOW, mode: () => "send" });
    await expect(failing.send({ to: "a@a.ru", subject: "Тема", text: letter }, async () => true, STRONG)).rejects.toThrow(/неизвестен/);
    const again = createPartnerOutreach({ gmail: fakeGmail().gmail, ledgerFile: file, now: () => NOW, mode: () => "send" });
    expect((await again.status()).remainingToday).toBe(2);
    expect((await again.status()).attemptsToday[0].state).toBe("unknown");
    const blocked = await again.send({ to: "a@a.ru", subject: "Тема", text: letter }, async () => false, STRONG).catch(e => e as Error);
    expect(String(blocked)).toMatch(/already_reserved/);
  });

  it("counts Moscow days, not UTC ones", () => {
    expect(moscowDay(new Date("2026-11-28T21:30:00Z"))).toBe("2026-11-29");
    expect(moscowDay(new Date("2026-11-28T20:59:00Z"))).toBe("2026-11-28");
  });
});

describe("owner-mailbox tools stay inside the scheduled mailing task", () => {
  const task = (tools: string[]) => ({ id: "t", agentId: "app:buzha", spec: { actor: "buzha", tools, checks: [] }, attempts: [] }) as unknown as AgentTask;
  it("an ordinary Buzha task (inbound mail, other agents) cannot reach the owner's mailbox", async () => {
    let called = 0;
    const tools = new BuzhaTools({ outreach: { status: async () => { called++; return {}; }, history: async () => ({}), send: async () => ({}) } as never, effect: async () => ({ execute: true, state: "started" }) });
    expect(BUZHA_TOOLS.some(tool => OUTREACH_TOOLS.includes(tool))).toBe(false);
    await expect(tools.invoke(task(BUZHA_TOOLS), "outreach_status", {})).rejects.toThrow(/вне полномочий/);
    expect(called).toBe(0);
    await tools.invoke(task(PARTNER_OUTREACH_TASK_TOOLS), "outreach_status", {});
    expect(called).toBe(1);
  });
  it("outreach_send goes through the task's effects journal with a gmail:outreach key", async () => {
    const keys: string[] = [];
    const tools = new BuzhaTools({ outreach: { status: async () => ({}), history: async () => ({}), send: async (_input: unknown, reserve: (key: string) => Promise<boolean>) => { await reserve("a".repeat(64)); return { id: "g1" }; } } as never,
      effect: async (_task, key, phase) => { keys.push(`${phase}:${key}`); return { execute: true, state: "started" }; } });
    const result = await tools.invoke(task(PARTNER_OUTREACH_TASK_TOOLS), "outreach_send", { to: "a@a.ru", subject: "s", text: "t" });
    expect(keys).toEqual(["begin:gmail:outreach:" + "a".repeat(64)]);
    expect(result.effectKey).toBe("gmail:outreach:" + "a".repeat(64));
  });
});

describe("the daily job", () => {
  it("waits for the owner's Gmail grant, then submits one task per Moscow day with the scoped tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "grant-"));
    const submitted: { requestKey: string; tools: string[]; quality: string }[] = [];
    const env: NodeJS.ProcessEnv = { OWNER_GMAIL_OAUTH_FILE: join(dir, "owner.json"), PARTNER_OUTREACH_BUZHA: "1" };
    const job = partnerOutreachJob({ env, now: () => NOW, identity: () => ({ id: "app:buzha" }) as never, submit: async (_i, input, internal) => { submitted.push({ requestKey: input.requestKey, tools: internal.tools, quality: input.quality }); return {}; } });
    expect(job.cadence).toEqual({ dailyAt: "12:00" });
    expect(await job.enabled!()).toBe(false);
    writeFileSync(join(dir, "owner.json"), "{}");
    expect(await job.enabled!()).toBe(true);
    expect(await partnerOutreachJob({ env: { ...env, PARTNER_OUTREACH_ENABLED: "0" }, identity: () => ({}) as never, submit: async () => ({}) }).enabled!()).toBe(false);
    // 09.12.2026, owner: Buzha does not run the mailing unless switched on explicitly.
    expect(await partnerOutreachJob({ env: { OWNER_GMAIL_OAUTH_FILE: env.OWNER_GMAIL_OAUTH_FILE }, identity: () => ({}) as never, submit: async () => ({}) }).enabled!()).toBe(false);
    await job.run();
    expect(submitted).toEqual([{ requestKey: "partner-outreach:2026-11-28", tools: PARTNER_OUTREACH_TASK_TOOLS, quality: "high" }]);
    expect(PARTNER_OUTREACH_TASK_TOOLS).not.toContain("browser_click");
    expect(PARTNER_OUTREACH_TASK_TOOLS).toEqual(expect.arrayContaining(["web_search", "web_read"]));
  });
  it("a rerun after a failed day task starts a fresh one; a living one is returned as is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "grant-")); writeFileSync(join(dir, "owner.json"), "{}");
    const keys: string[] = [];
    const states: Record<string, string> = { "partner-outreach:2026-11-28": "failed", "partner-outreach:2026-11-28#2": "running" };
    const job = partnerOutreachJob({ env: { OWNER_GMAIL_OAUTH_FILE: join(dir, "owner.json"), PARTNER_OUTREACH_BUZHA: "1" }, now: () => NOW, identity: () => ({ id: "app:buzha" }) as never,
      submit: async (_i, input) => { keys.push(input.requestKey); return { task: { state: states[input.requestKey] ?? "queued" } }; } });
    await job.run();
    expect(keys).toEqual(["partner-outreach:2026-11-28", "partner-outreach:2026-11-28#2"]);
    const tried: string[] = [];
    const changed = partnerOutreachJob({ env: { OWNER_GMAIL_OAUTH_FILE: join(dir, "owner.json"), PARTNER_OUTREACH_BUZHA: "1" }, now: () => NOW, identity: () => ({ id: "app:buzha" }) as never,
      submit: async (_i, input) => { tried.push(input.requestKey); if (tried.length === 1) throw new Error("Ключ запроса уже связан с другим поручением"); return { task: { state: "queued" } }; } });
    await changed.run();
    expect(tried).toEqual(["partner-outreach:2026-11-28", "partner-outreach:2026-11-28#2"]);
  });
  it("29.11.2026: a day ChatGPT took through SnarkBridge is not submitted to the queue", async () => {
    const dir = mkdtempSync(join(tmpdir(), "grant-")); writeFileSync(join(dir, "owner.json"), "{}");
    const keys: string[] = [];
    const job = partnerOutreachJob({ env: { OWNER_GMAIL_OAUTH_FILE: join(dir, "owner.json"), PARTNER_OUTREACH_BUZHA: "1" }, now: () => NOW, identity: () => ({ id: "app:buzha" }) as never,
      claimed: async day => day === "2026-11-28", submit: async (_i, input) => { keys.push(input.requestKey); return {}; } });
    expect(await job.run()).toEqual({ skipped: "claimed_by_chatgpt", day: "2026-11-28" });
    expect(keys).toEqual([]);
  });
  it("30.11.2026: the queue accepts the day's contract, and it never hands the mailing to a sub-task", () => {
    const contract = partnerOutreachContract();
    // wallMinutes 720 was refused with «Некорректный бюджет» on every run from 28.11 to 30.11.
    expect(() => normalizeSpec({ title: "t", actor: "buzha", goal: partnerOutreachPrompt("2026-11-30"), ...contract, tools: PARTNER_OUTREACH_TASK_TOOLS } as TaskSpec)).not.toThrow();
    expect(PARTNER_OUTREACH_TASK_TOOLS).not.toContain("delegate");
    expect(contract.allowedExecutors).toEqual([...OUTREACH_WRITERS]);
    expect(contract.allowedExecutors).not.toEqual(expect.arrayContaining(["codex_cli"]));
  });
});

describe("owner, 28.11.2026: only a strong model writes, and the owner sees every letter first", () => {
  it("refuses a letter from the free or local model before reserving anything", async () => {
    let reserved = 0;
    const outreach = createPartnerOutreach({ gmail: fakeGmail().gmail, ledgerFile: ledger(), now: () => NOW, mode: () => "draft" });
    for (const executor of ["buzha_free", "buzha_local", undefined])
      await expect(outreach.send({ to: "d@d.ru", subject: "Тема", text: letter }, async () => { reserved++; return true; }, { executor })).rejects.toThrow(/weak_writer/);
    expect(reserved).toBe(0);
  });
  it("29.11.2026: ChatGPT through SnarkBridge is an allowed author; the ledger keeps it as the writer", async () => {
    const outreach = createPartnerOutreach({ gmail: fakeGmail().gmail, ledgerFile: ledger(), now: () => NOW, mode: () => "send" });
    await outreach.send({ to: "info@expo-studio.ru", subject: "Медиаконтент для стендов", text: letter }, async () => true, { executor: "chatgpt_bridge", model: "ChatGPT через SnarkBridge" });
    expect((await outreach.status()).attemptsToday[0]).toMatchObject({ state: "sent", executor: "chatgpt_bridge" });
  });
  it("in draft mode the letter lands in the owner's Drafts with the label, and the ledger keeps the writer and model", async () => {
    const { gmail, calls } = fakeGmail();
    const outreach = createPartnerOutreach({ gmail, ledgerFile: ledger(), now: () => NOW, mode: () => "draft" });
    const result: any = await outreach.send({ to: "info@expo-studio.ru", subject: "Медиаконтент для стендов", text: letter }, async () => true, STRONG);
    expect(result).toMatchObject({ drafted: true, messageGmailId: "m-info@expo-studio.ru", author: STRONG });
    expect(calls).toContain("draft:info@expo-studio.ru:Label_7");
    expect(calls.some(c => c.startsWith("send:"))).toBe(false);
    const status = await outreach.status();
    expect(status.mode).toBe("draft");
    expect(status.remainingToday).toBe(2);
    expect(status.attemptsToday[0]).toMatchObject({ state: "drafted", executor: "buzha_codex", model: "gpt-5.5" });
  });
  it("a draft the owner has sent gets the label on the sent letter", async () => {
    const file = ledger();
    const first = fakeGmail();
    await createPartnerOutreach({ gmail: first.gmail, ledgerFile: file, now: () => NOW, mode: () => "draft" }).send({ to: "info@expo-studio.ru", subject: "Тема", text: letter }, async () => true, STRONG);
    const sentByOwner = { ...msg("info@expo-studio.ru", NOW.toISOString()), id: "owner-sent", labels: ["SENT"] };
    const later = fakeGmail({ mailbox: [sentByOwner] });
    const status = await createPartnerOutreach({ gmail: later.gmail, ledgerFile: file, now: () => NOW, mode: () => "draft" }).status();
    expect(later.calls).toContain("label:owner-sent:Label_7");
    expect(status.attemptsToday[0].sentByOwner).toBe("owner-sent");
  });
});

describe("durable scheduled partner outreach (owner 04.12.2026)", () => {
  it("uses scheduled mode by default and preserves the explicit manual override", () => {
    expect(outreachMode({})).toBe("scheduled");
    expect(outreachMode({ PARTNER_OUTREACH_MODE: "send" })).toBe("scheduled");
    expect(outreachMode({ PARTNER_OUTREACH_MODE: "draft" })).toBe("draft");
  });
  it("queues three, sends only one per 30 minutes, survives restart and never repeats", async () => {
    const file = ledger(), { gmail, calls } = fakeGmail();
    let clock = new Date(NOW);
    const make = () => createPartnerOutreach({ gmail, ledgerFile: file, now: () => clock, mode: () => "scheduled" });
    let outreach = make();
    for (const to of ["a@one.ru", "b@two.ru", "c@three.ru"])
      expect(await outreach.send({ to, subject: "Медиаконтент для стендов", text: letter }, async () => true, STRONG)).toMatchObject({ scheduled: true });
    expect(calls.filter(c => c.startsWith("send:"))).toHaveLength(0);
    await expect(outreach.send({ to: "d@four.ru", subject: "Тема", text: letter }, async () => true, STRONG)).rejects.toThrow(/daily_limit/);
    await outreach.dispatchDue();
    expect(calls.filter(c => c.startsWith("send:"))).toHaveLength(1);
    outreach = make();
    clock = new Date(NOW.getTime() + 29 * 60_000);
    await outreach.dispatchDue();
    expect(calls.filter(c => c.startsWith("send:"))).toHaveLength(1);
    clock = new Date(NOW.getTime() + 30 * 60_000);
    await outreach.dispatchDue();
    expect(calls.filter(c => c.startsWith("send:"))).toHaveLength(2);
    clock = new Date(NOW.getTime() + 60 * 60_000);
    await outreach.dispatchDue();
    await outreach.dispatchDue();
    expect(calls.filter(c => c.startsWith("send:"))).toHaveLength(3);
    expect((await outreach.journal()).attemptsToday.map(a => a.state)).toEqual(["sent", "sent", "sent"]);
  });

  it("respects manual mail, checks duplicate domains, and expires stale queue items", async () => {
    const file = ledger(), sentToday: Msg[] = [], mailbox: Msg[] = [];
    const { gmail, calls } = fakeGmail({ sentToday, mailbox });
    let clock = new Date(NOW);
    const outreach = createPartnerOutreach({ gmail, ledgerFile: file, now: () => clock, mode: () => "scheduled" });
    await outreach.send({ to: "a@one.ru", subject: "Тема", text: letter }, async () => true, STRONG);
    await expect(outreach.send({ to: "b@one.ru", subject: "Тема", text: letter }, async () => true, STRONG)).rejects.toThrow(/already_contacted/);
    sentToday.push(msg("manual@other.ru", NOW.toISOString()));
    await outreach.dispatchDue();
    expect(calls.filter(c => c.startsWith("send:"))).toHaveLength(0);
    clock = new Date(NOW.getTime() + 30 * 60_000);
    mailbox.push(msg("a@one.ru", clock.toISOString()));
    await outreach.dispatchDue();
    expect(calls.filter(c => c.startsWith("send:"))).toHaveLength(0);
    expect((await outreach.journal()).attemptsToday[0].state).toBe("cancelled");
    mailbox.length = 0;
    await outreach.send({ to: "b@two.ru", subject: "Тема", text: letter }, async () => true, STRONG);
    clock = new Date("2026-11-29T09:00:00Z");
    await outreach.dispatchDue();
    expect(calls.filter(c => c.startsWith("send:"))).toHaveLength(0);
  });

  it("does not retry an ambiguous send after restart", async () => {
    const file = ledger(), { gmail, calls } = fakeGmail({ sendFails: true });
    let clock = new Date(NOW);
    const make = () => createPartnerOutreach({ gmail, ledgerFile: file, now: () => clock, mode: () => "scheduled" });
    await make().send({ to: "a@one.ru", subject: "Тема", text: letter }, async () => true, STRONG);
    await expect(make().dispatchDue()).rejects.toThrow(/неизвестен/);
    clock = new Date(NOW.getTime() + 60 * 60_000);
    await make().dispatchDue();
    expect(calls.filter(c => c.startsWith("send:"))).toHaveLength(1);
    expect((await make().journal()).attemptsToday[0].state).toBe("unknown");
  });
});
