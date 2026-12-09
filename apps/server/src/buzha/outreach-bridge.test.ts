import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRIDGE_WRITER, createOutreachBridge, OUTREACH_PROMPT_HEAD, OUTREACH_STALL_MS } from "./outreach-bridge";
import { partnerOutreachPrompt } from "./partner-outreach";
import type { AgentTask } from "../agent-ops/types";

const NOW = new Date("2026-11-29T10:00:00Z"); // 13:00 МСК
const DAY = "2026-11-29";
const CHATGPT = "mcp:snarkbridge-chatgpt";
const task = (id: string, state: string, createdAt = "2026-11-29T06:00:04Z", day = DAY) =>
  ({ id, agentId: "app:buzha", state, createdAt, reason: "Codex: достигнут резерв владельца", spec: { goal: partnerOutreachPrompt(day) } }) as unknown as AgentTask;

function setup(tasks: AgentTask[] = [], at: Date = NOW) {
  const dir = mkdtempSync(join(tmpdir(), "outreach-bridge-"));
  const cancelled: string[] = [], letters: { input: unknown; author: unknown }[] = [], notes: { subject: string; body: string }[] = [];
  const reserved: string[] = [], gmailDown = { now: false };
  const outreach = {
    status: async () => { if (gmailDown.now) throw new Error("BUZHA_GMAIL_API: gmail_http_403_rateLimitExceeded"); return { moscowDay: DAY, remainingToday: 3 - letters.length, attemptsToday: letters.map((_, i) => ({ to: `a${i}@x.ru`, subject: "Тема", state: "sent", gmailId: `g${i}`, executor: BRIDGE_WRITER, model: "ChatGPT" })) }; },
    journal: async () => ({ remainingToday: 3 - letters.length, attemptsToday: letters.map((_, i) => ({ to: `a${i}@x.ru`, subject: "Тема", state: "sent", gmailId: `g${i}`, executor: BRIDGE_WRITER, model: "ChatGPT" })) }),
    examples: async () => ({ letters: [] }),
    history: async (query: string) => ({ query, messages: [] }),
    send: async (input: unknown, reserve: (key: string) => Promise<boolean>, author: unknown) => {
      if (!await reserve("k-" + JSON.stringify(input))) throw new Error("OUTREACH_REFUSED already_reserved: повтор");
      reserved.push("k"); letters.push({ input, author }); return { sent: true, author };
    }
  };
  const bridge = createOutreachBridge({ tasks: () => tasks, now: () => at, stateFile: join(dir, "state.json"), reportDir: join(dir, "work"), outreach: () => outreach as never,
    cancel: async id => { cancelled.push(id); const t = tasks.find(x => x.id === id); if (t) (t as { state: string }).state = "cancelled"; },
    notify: async (subject, body) => { notes.push({ subject, body }); } });
  return { bridge, cancelled, letters, notes, dir, reserved, gmailDown };
}

describe("ChatGPT writes the partner mailing through SnarkBridge", () => {
  it("claims the day: the waiting queue task is cancelled, status, examples and the bridge wording come back", async () => {
    const f = setup([task("t-wait", "waiting_executor"), task("t-old", "verified", "2026-11-28T06:00:00Z", "2026-11-28")]);
    const claim = await f.bridge.claim(CHATGPT);
    expect(f.cancelled).toEqual(["t-wait"]);
    expect(claim).toMatchObject({ day: DAY, claim: { by: CHATGPT, cancelledTasks: ["t-wait"] }, status: { remainingToday: 3 } });
    expect(claim.instructions.startsWith(OUTREACH_PROMPT_HEAD + DAY)).toBe(true);
    expect(claim.instructions).toContain("outreach_report {report}");
    expect(claim.instructions).not.toContain("web_search {query}");
    expect(await f.bridge.claimed(DAY)).toBe(true);
    expect((await f.bridge.claim(CHATGPT)).claim.claimedAt).toBe(claim.claim.claimedAt); // the same day again: same claim
  });
  it("takes a new day only in Moscow working hours; a taken day continues later", async () => {
    const dir = mkdtempSync(join(tmpdir(), "outreach-hours-"));
    let at = new Date("2026-11-29T04:30:00Z"); // 07:30 МСК
    const make = () => createOutreachBridge({ tasks: () => [], now: () => at, stateFile: join(dir, "state.json"), reportDir: dir, cancel: async () => {},
      outreach: () => ({ status: async () => ({}), examples: async () => ({}) }) as never });
    await expect(make().claim(CHATGPT)).rejects.toMatchObject({ code: "outside_hours" });
    at = new Date("2026-11-29T07:00:00Z"); // 10:00 МСК
    await make().claim(CHATGPT);
    at = new Date("2026-11-29T17:30:00Z"); // 20:30 МСК: the same day, already taken
    expect((await make().claim(CHATGPT)).day).toBe(DAY);
  });
  it("refuses the day while another writer runs it or after the queue finished it", async () => {
    await expect(setup([task("t-run", "running")]).bridge.claim(CHATGPT)).rejects.toMatchObject({ code: "day_busy" });
    await expect(setup([task("t-pause", "paused")]).bridge.claim(CHATGPT)).rejects.toMatchObject({ code: "day_busy" });
    await expect(setup([task("t-done", "verified")]).bridge.claim(CHATGPT)).rejects.toMatchObject({ code: "day_done" });
  });
  it("sends only after the claim, as chatgpt_bridge, and never twice for the same letter", async () => {
    const f = setup();
    await expect(f.bridge.send(CHATGPT, { to: "a@x.ru", subject: "Тема", text: "..." })).rejects.toMatchObject({ code: "not_claimed" });
    await f.bridge.claim(CHATGPT);
    const letter = { to: "a@x.ru", subject: "Тема", text: "...", model: "GPT-5.5 Thinking", executor: "buzha_codex" };
    await f.bridge.send(CHATGPT, letter);
    expect(f.letters[0].author).toEqual({ executor: BRIDGE_WRITER, model: "ChatGPT через SnarkBridge (GPT-5.5 Thinking; со слов клиента)" });
    expect(f.letters[0].input).not.toHaveProperty("executor");
    await expect(f.bridge.send(CHATGPT, letter)).rejects.toThrow(/already_reserved/);
    await expect(f.bridge.send("owner", letter)).rejects.toMatchObject({ code: "not_claimed" });
  });
  it("the report closes the day with the tool's own ledger appended; the day cannot be taken again", async () => {
    const f = setup();
    await f.bridge.claim(CHATGPT);
    await f.bridge.send(CHATGPT, { to: "a@x.ru", subject: "Тема", text: "..." });
    await expect(f.bridge.report(CHATGPT, "коротко")).rejects.toMatchObject({ code: "bad_report" });
    const done = await f.bridge.report(CHATGPT, "Отчёт: найдено 6, проверено 2, отклонено 4, отправлено 1. Причина недобора: у остальных нет публичного email на сайте.");
    expect(readFileSync(done.reportPath, "utf8")).toMatch(/Журнал инструмента за 2026-11-29[\s\S]*a0@x\.ru · Тема · sent · g0 · chatgpt_bridge/);
    await expect(f.bridge.claim(CHATGPT)).rejects.toMatchObject({ code: "day_reported" });
    await expect(f.bridge.send(CHATGPT, { to: "b@x.ru", subject: "Тема", text: "..." })).rejects.toMatchObject({ code: "day_reported" });
  });
  it("03.12.2026: the report is saved and the day closed even when Gmail answers 403", async () => {
    const f = setup();
    await f.bridge.claim(CHATGPT);
    f.gmailDown.now = true;
    const done = await f.bridge.report(CHATGPT, "Отчёт: найдено 11, проверено 1, отправлено 0. Причина недобора: Gmail временно не отвечает, письма не создавались.");
    expect(readFileSync(done.reportPath, "utf8")).toContain("писем нет");
    await expect(f.bridge.claim(CHATGPT)).rejects.toMatchObject({ code: "day_reported" });
  });
  it("tells the owner once when the day task waits for an executor longer than two hours, and stays quiet once ChatGPT took the day", async () => {
    const fresh = setup([task("t-new", "waiting_executor", new Date(NOW.getTime() - OUTREACH_STALL_MS + 60_000).toISOString())]);
    expect(await fresh.bridge.watch()).toEqual({ skipped: "nothing_stuck" });
    const f = setup([task("t-wait", "waiting_executor")]);
    expect(await f.bridge.watch()).toEqual({ alerted: "t-wait" });
    expect(f.notes).toHaveLength(1);
    expect(f.notes[0].subject).toBe("Рассылка за 2026-11-29 ждёт исполнителя 3 ч");
    expect(f.notes[0].body).toContain("Codex: достигнут резерв владельца");
    expect(await f.bridge.watch()).toEqual({ skipped: "alerted" });
    const taken = setup([task("t-wait", "waiting_executor")]);
    await taken.bridge.claim(CHATGPT);
    expect(await taken.bridge.watch()).toEqual({ skipped: "claimed" });
    expect(taken.notes).toHaveLength(0);
  });
  it("09.12.2026: with no Buzha day task, a day ChatGPT has not taken by 15:00 МСК is told to the owner once", async () => {
    const early = setup();
    expect(await early.bridge.watch()).toEqual({ skipped: "nothing_stuck" });
    const late = setup([], new Date("2026-11-29T12:30:00Z"));
    expect(await late.bridge.watch()).toEqual({ alerted: "unclaimed" });
    expect(late.notes).toHaveLength(1);
    expect(late.notes[0].subject).toBe("Рассылка за 2026-11-29: ChatGPT не взял день");
    expect(await late.bridge.watch()).toEqual({ skipped: "alerted" });
  });
});
