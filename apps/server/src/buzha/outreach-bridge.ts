/**
 * The partner mailing written by ChatGPT through SnarkBridge (owner, 29.11.2026: «можно использовать не Codex, а ChatGPT
 * через бридж, он пока не тратит кредиты»). ChatGPT is a strong writer, so it is allowed to write the owner's letters;
 * the free catalog models stay excluded (their 28.11 letters were the reason for the strong-writer rule).
 *
 * The day belongs to one writer. A ChatGPT automation claims the Moscow day first (outreach_claim): a waiting queue task
 * of the same day is cancelled, a running or finished one makes the claim refuse, and the daily queue job no longer
 * submits a task for a claimed day, so Codex is not spent when ChatGPT did the work. Every letter still goes through
 * the one shared send tool (same lock, same three-per-day ledger, same duplicate and wording checks). The author is
 * set here from the authenticated SnarkBridge identity, never from the request body.
 */
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentTask } from "../agent-ops/types";
import { TERMINAL_STATES, WAITING_STATES } from "../agent-ops/types";
import { buzhaHome } from "./memory";
import { moscowDay, partnerOutreachPrompt, sharedPartnerOutreach, type createPartnerOutreach } from "./partner-outreach";

/** The SnarkBridge client «chatgpt» reaches SnarkRoute as mcp:snarkbridge-chatgpt (bridge_snarkbrowser/_call). */
export const BRIDGE_CLIENT_ID = "mcp:snarkbridge-chatgpt";
export const BRIDGE_WRITER = "chatgpt_bridge";
export const OUTREACH_PROMPT_HEAD = "Ежедневная адресная коммерческая рассылка Сергея Козинцева мультимедиа-партнёрам за ";
/** A day task waiting this long for an executor is reported to the owner through the Secretary, once a day. */
export const OUTREACH_STALL_MS = 2 * 60 * 60_000;
/** Moscow hour after which a day ChatGPT has not taken is told to the owner. */
export const OUTREACH_UNCLAIMED_ALERT_HOUR = 15;
/** Moscow hours [from, to) in which ChatGPT may take a new mailing day; a day already taken continues outside them. */
export const OUTREACH_HOURS = [10, 19] as const;

type DayRecord = { claimedAt?: string; by?: string; cancelledTasks?: string[]; reportedAt?: string; reportPath?: string; alertedAt?: string };
type ReplyRecord = { draftedAt?: string; alertedAt?: string; from?: string; subject?: string };
type BridgeState = { days: Record<string, DayRecord>; effects: Record<string, string>; replies: Record<string, ReplyRecord>; repliesCheckedAt?: string };
/** A partner's answer with neither the owner's reply nor a draft for this long is told to him once (25.12.2026). */
export const REPLY_STALE_MS = 3 * 86_400_000;
/** The stale-answer check reads reply threads, the expensive part of Gmail's quota: at most every six hours. */
export const REPLY_CHECK_MS = 6 * 3_600_000;
type Outreach = ReturnType<typeof createPartnerOutreach>;
export class OutreachBridgeRefused extends Error { constructor(readonly code: string, message: string, readonly status = 409) { super(message); } }

export const isOutreachDayTask = (task: AgentTask, day: string) => task.agentId === "app:buzha" && typeof task.spec.goal === "string"
  && task.spec.goal.startsWith(OUTREACH_PROMPT_HEAD + day + " ");

export function createOutreachBridge(deps: {
  tasks: () => AgentTask[];
  cancel: (id: string, reason: string) => Promise<unknown>;
  notify?: (subject: string, body: string) => Promise<unknown>;
  outreach?: () => Outreach;
  stateFile?: string; reportDir?: string; now?: () => Date;
}) {
  const now = deps.now ?? (() => new Date());
  const outreach = deps.outreach ?? sharedPartnerOutreach;
  const stateFile = deps.stateFile ?? join(buzhaHome(), "data", "partner-outreach-bridge.json");
  const reportDir = deps.reportDir ?? join(buzhaHome(), "data", "agent-work");
  let lock: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const run = lock.then(fn); lock = run.catch(() => undefined); return run; };
  async function read(): Promise<BridgeState> {
    try { const value = JSON.parse(await readFile(stateFile, "utf8")) as Partial<BridgeState>; return { days: value.days ?? {}, effects: value.effects ?? {}, replies: value.replies ?? {}, repliesCheckedAt: value.repliesCheckedAt }; }
    catch { return { days: {}, effects: {}, replies: {} }; }
  }
  async function write(state: BridgeState) {
    await mkdir(dirname(stateFile), { recursive: true });
    const keep = Object.keys(state.days).sort().slice(-60); state.days = Object.fromEntries(keep.map(day => [day, state.days[day]]));
    const temp = stateFile + ".tmp"; await writeFile(temp, JSON.stringify(state, null, 1)); await rename(temp, stateFile);
  }
  const today = () => moscowDay(now());
  const dayTasks = (day: string) => deps.tasks().filter(task => isOutreachDayTask(task, day));

  /** The same standing instruction, with the bridge's tool names. */
  function instructions(day: string) {
    return [partnerOutreachPrompt(day)
      .replace("Перенесена из ChatGPT Automations, где запуск по расписанию перестал получать Gmail.", "Пишешь ты, ChatGPT, через SnarkBridge; день уже закреплён за тобой (outreach_claim).")
      .replace("Поиск — web_search {query}", "Поиск — твой собственный веб-поиск")
      .replace("чтение сайта — web_read {url}", "чтение сайта — web_read {url} SnarkBridge или твой браузер")
      .replace("Сначала outreach_status {} и outreach_examples {} одним пакетом", "outreach_claim уже вернул status и examples (свежий остаток — outreach_status {})")
      .replace("и outreach_portfolio {} — публичное портфолио", "и portfolio — публичное портфолио")
      .replace("только из outreach_portfolio:", "только из portfolio, который вернул outreach_claim:")
      .replace("outreach_send {to,subject,text,from?}", "outreach_send {to,subject,text,from?,model}")
      .replace(/6\. answer\.md:/, "6. Отчёт — один вызов outreach_report {report} в конце:"),
      "Ответы партнёров: status.pendingReplies — цепочки, где последнее письмо от партнёра, а Сергей ещё не ответил. Для каждой с hasDraft=false подготовь ответ через outreach_reply_draft {threadId,text,model}: от первого лица, по существу их письма, 20–250 слов, работы и награды только из portfolio, в конце подпись «Сергей Козинцев». Это только черновик в той же цепочке: Сергей сам прочитает, поправит и отправит (владелец, 25.12.2026: такие ответы без него не отправляются). Не обещай цен, сроков, условий, показа или лицензии работ. На отказ партнёра черновик не нужен — только строка в отчёте. Черновики ответов не входят в лимит трёх писем.",
      "Отчёт обязателен и при нуле писем: только он закрывает день. Не вызывай outreach_report, пока не закончил работу."].join("\n");
  }

  /** A draft reply to a partner's answer; the owner gets one note from the Secretary and sends it himself. */
  async function replyDraft(by: string, input: { threadId?: unknown; text?: unknown; from?: unknown; model?: unknown }) {
    await requireClaim(by);
    const model = typeof input.model === "string" && input.model.trim() ? input.model.trim().slice(0, 60) : "модель не названа";
    const result = await outreach().draftReply({ threadId: String(input.threadId ?? ""), text: String(input.text ?? ""), ...(input.from ? { from: String(input.from) } : {}) },
      { executor: BRIDGE_WRITER, model: `ChatGPT через SnarkBridge (${model}; со слов клиента)` });
    const threadId = String(input.threadId ?? "");
    if (!result.alreadyDrafted) {
      const to = result.repliesTo;
      await deps.notify?.(`Ответ партнёра: ${(to?.from ?? "").slice(0, 80)} — черновик готов`, [
        `${to?.from ?? "Партнёр"} ответил${to?.at ? " " + to.at.slice(0, 10) : ""} на письмо «${to?.subject ?? ""}».`,
        to?.snippet ? `Их письмо (начало): ${to.snippet}` : "",
        `Черновик ответа:\n\n${result.text}`,
        `Он лежит в Gmail → Черновики, в той же цепочке: https://mail.google.com/mail/u/0/#all/${threadId}`,
        "Ничего не отправлено. Правь и отправляй сам, или удали черновик, если отвечать не нужно."].filter(Boolean).join("\n\n")).catch(() => undefined);
    }
    await serial(async () => { const state = await read(); state.replies[threadId] = { ...state.replies[threadId], draftedAt: now().toISOString(), from: result.repliesTo?.from, subject: result.repliesTo?.subject }; await write(state); });
    return { drafted: true, alreadyDrafted: Boolean(result.alreadyDrafted), threadId, draftId: (result as { draftId?: string }).draftId, to: result.to, note: result.note };
  }

  /** An answer nobody followed up for three days is told to the owner once, whether or not ChatGPT ran. */
  async function watchReplies() {
    const state = await read();
    if (state.repliesCheckedAt && now().getTime() - Date.parse(state.repliesCheckedAt) < REPLY_CHECK_MS) return { skipped: "recent" };
    const status = await outreach().status() as { pendingReplies?: { threadId: string; from: string; subject: string; at?: string; snippet: string; hasDraft: boolean }[] };
    const stale = (status.pendingReplies ?? []).filter(r => !r.hasDraft && r.at && now().getTime() - Date.parse(r.at) >= REPLY_STALE_MS && !state.replies[r.threadId]?.alertedAt && !state.replies[r.threadId]?.draftedAt);
    if (stale.length) await deps.notify?.(`Ответы партнёров ждут тебя: ${stale.length}`, [
      "Эти ответы на письма рассылки висят больше трёх суток: ни твоего ответа, ни черновика.",
      ...stale.map(r => `• ${r.from} — «${r.subject}» (${(r.at ?? "").slice(0, 10)}): ${r.snippet.slice(0, 200)}\n  https://mail.google.com/mail/u/0/#all/${r.threadId}`),
      "Черновик подготовит ChatGPT в следующий день рассылки; отправляешь всегда ты."].join("\n\n")).catch(() => undefined);
    return serial(async () => {
      const fresh = await read();
      for (const r of stale) fresh.replies[r.threadId] = { ...fresh.replies[r.threadId], alertedAt: now().toISOString(), from: r.from, subject: r.subject };
      fresh.repliesCheckedAt = now().toISOString(); await write(fresh);
      return { alerted: stale.map(r => r.threadId) };
    });
  }

  /** ChatGPT takes the Moscow day; idempotent within the day for the same client. */
  async function claim(by: string) {
    return serial(async () => {
      const day = today(), state = await read(), record = state.days[day];
      if (record?.reportedAt) throw new OutreachBridgeRefused("day_reported", `Рассылка за ${day} уже закрыта отчётом в ${record.reportedAt}.`);
      if (!record?.claimedAt) {
        // The automation runs hourly (one slot for the mailing and the queue shift): letters go out in working hours only.
        const hour = new Date(now().getTime() + 3 * 3_600_000).getUTCHours();
        if (hour < OUTREACH_HOURS[0] || hour >= OUTREACH_HOURS[1]) throw new OutreachBridgeRefused("outside_hours", `Рассылка только с ${OUTREACH_HOURS[0]}:00 до ${OUTREACH_HOURS[1]}:00 по Москве; сейчас ${hour}:xx. Пропусти рассылку в этом запуске.`);
        const tasks = dayTasks(day);
        const done = tasks.find(task => task.state === "verified");
        if (done) throw new OutreachBridgeRefused("day_done", `Рассылку за ${day} уже выполнила очередь (задача ${done.id}). Новых писем сегодня не пиши.`);
        const busy = tasks.find(task => !TERMINAL_STATES.has(task.state) && !WAITING_STATES.has(task.state));
        if (busy) throw new OutreachBridgeRefused("day_busy", `Задача рассылки за ${day} (${busy.id}) сейчас в состоянии «${busy.state}»: её ведёт другой исполнитель или она ждёт владельца. Не пиши, чтобы не было двух авторов за день.`);
        const cancelled: string[] = [];
        for (const task of tasks.filter(task => WAITING_STATES.has(task.state))) {
          await deps.cancel(task.id, `День ${day} взял ChatGPT через SnarkBridge (outreach_claim); очередь не тратит подписку.`); cancelled.push(task.id);
        }
        state.days[day] = { ...record, claimedAt: now().toISOString(), by, cancelledTasks: cancelled };
        await write(state);
      } else if (record.by !== by) throw new OutreachBridgeRefused("claimed_by_other", `День ${day} закреплён за ${record.by}.`, 403);
      const api = outreach();
      // 15.12.2026: the owner's public portfolio from his libraries comes with the day, so ChatGPT needs no new bridge tool.
      const [status, examples, portfolio] = await Promise.all([api.status(), api.examples(), api.portfolio ? api.portfolio() : Promise.resolve(undefined)]);
      return { day, claim: state.days[day], status, examples, ...(portfolio !== undefined ? { portfolio } : {}), instructions: instructions(day) };
    });
  }

  async function requireClaim(by: string) {
    const day = today(), record = (await read()).days[day];
    if (!record?.claimedAt || record.by !== by) throw new OutreachBridgeRefused("not_claimed", `Сначала outreach_claim: день ${day} не закреплён за этим клиентом.`);
    if (record.reportedAt) throw new OutreachBridgeRefused("day_reported", `День ${day} уже закрыт отчётом.`);
    return day;
  }

  /** One letter through the shared send tool. The write-ahead record lives in this module's own state file. */
  async function send(by: string, input: { to?: unknown; subject?: unknown; text?: unknown; from?: unknown; model?: unknown }) {
    await requireClaim(by);
    const model = typeof input.model === "string" && input.model.trim() ? input.model.trim().slice(0, 60) : "модель не названа";
    const reserve = (key: string) => serial(async () => {
      const state = await read();
      if (state.effects[key]) return false;
      state.effects[key] = now().toISOString(); await write(state); return true;
    });
    return outreach().send({ to: String(input.to ?? ""), subject: String(input.subject ?? ""), text: String(input.text ?? ""), ...(input.from ? { from: String(input.from) } : {}) },
      reserve, { executor: BRIDGE_WRITER, model: `ChatGPT через SnarkBridge (${model}; со слов клиента)` });
  }

  /** Closes the day: the report is kept next to the queue's answers, the day is not taken again. */
  async function report(by: string, text: unknown) {
    const day = await requireClaim(by);
    if (typeof text !== "string" || text.trim().length < 80 || text.length > 60_000) throw new OutreachBridgeRefused("bad_report", "Нужен отчёт от 80 до 60 000 символов: найдено, проверено, отклонено, отправлено, причина недобора.", 400);
    // 03.12.2026: the report was lost to a Gmail 403 (per-minute quota); closing the day needs only the tool's journal.
    const status = await outreach().journal();
    const path = join(reportDir, `partner-outreach-${day}-chatgpt`, "answer.md");
    await mkdir(dirname(path), { recursive: true });
    const ledger = status.attemptsToday.map(a => `- ${a.to} · ${a.subject} · ${a.state}${a.gmailId ? ` · ${a.gmailId}` : ""} · ${a.executor ?? "?"} · ${a.model ?? "?"}`).join("\n") || "- писем нет";
    await writeFile(path, `${text.trim()}\n\n---\nЖурнал инструмента за ${day} (журнал попыток, не со слов модели):\n${ledger}\n`);
    return serial(async () => {
      const state = await read(); state.days[day] = { ...state.days[day], reportedAt: now().toISOString(), reportPath: path }; await write(state);
      return { day, reportPath: path, attemptsToday: status.attemptsToday, remainingToday: status.remainingToday };
    });
  }

  async function claimed(day: string) { return Boolean((await read()).days[day]?.claimedAt); }

  /** A day task stuck without an executor is told to the owner once, instead of waiting silently for twelve hours. */
  async function watch() {
    const day = today(), state = await read(), record = state.days[day];
    if (record?.claimedAt || record?.alertedAt) return { skipped: record?.claimedAt ? "claimed" : "alerted" };
    const stuck = dayTasks(day).find(task => task.state === "waiting_executor" && now().getTime() - Date.parse(task.createdAt) >= OUTREACH_STALL_MS);
    if (!stuck) {
      // 09.12.2026: Buzha no longer gets a day task (the owner: she is for outside communication), so ChatGPT is the only
      // writer. A day it has not taken by OUTREACH_UNCLAIMED_ALERT_HOUR is told to the owner once.
      const hour = new Date(now().getTime() + 3 * 3_600_000).getUTCHours();
      if (hour < OUTREACH_UNCLAIMED_ALERT_HOUR || dayTasks(day).length) return { skipped: "nothing_stuck" };
      await deps.notify?.(`Рассылка за ${day}: ChatGPT не взял день`, [
        `К ${OUTREACH_UNCLAIMED_ALERT_HOUR}:00 по Москве автоматизация ChatGPT не вызвала outreach_claim, писем за ${day} нет.`,
        "Бужа рассылку не ведёт. Проверь автоматизацию рассылки в ChatGPT: похоже, она не запустилась или не дошла до SnarkBridge."].join("\n\n"));
      return serial(async () => { const fresh = await read(); fresh.days[day] = { ...fresh.days[day], alertedAt: now().toISOString() }; await write(fresh); return { alerted: "unclaimed" }; });
    }
    const hours = Math.floor((now().getTime() - Date.parse(stuck.createdAt)) / 3_600_000);
    await deps.notify?.(`Рассылка за ${day} ждёт исполнителя ${hours} ч`, [
      `Задача ${stuck.id} стоит без исполнителя с ${stuck.createdAt}.`, `Причина: ${stuck.reason.slice(0, 1200)}`,
      "Письма пишут только сильные модели, бесплатная не подменяет. Что сработает само: откроется Codex или Claude, либо ChatGPT-автоматизация рассылки возьмёт день через outreach_claim.",
      "Если автоматизация ChatGPT сегодня уже должна была пройти, проверь её в ChatGPT: похоже, она не дошла до SnarkBridge."].join("\n\n"));
    return serial(async () => { const fresh = await read(); fresh.days[day] = { ...fresh.days[day], alertedAt: now().toISOString() }; await write(fresh); return { alerted: stuck.id }; });
  }

  async function history(by: string, query: unknown) { await requireClaim(by); return outreach().history(String(query ?? "")); }
  async function status(by: string) { await requireClaim(by); return outreach().status(); }

  /** Persist actual dispatch results beside the morning report even after the day was closed.
   * The send ledger is the source of truth; no additional model or Gmail read is needed. */
  async function refreshDispatchReport() {
    return serial(async () => {
      const day = today(), state = await read(), record = state.days[day];
      if (!record?.reportPath) return;
      const journal = await outreach().journal();
      const rows = journal.attemptsToday.map(a => `- ${a.to} · ${a.state} · ${a.sentAt ?? a.at}${a.gmailId ? " · Gmail ID " + a.gmailId : ""}${a.reason ? " · " + a.reason : ""}${a.labelled === false ? " · метка не подтверждена" : ""}`).join("\n");
      const marker = "\n\n## Фактическое состояние очереди (SnarkRoute)\n";
      const original = await readFile(record.reportPath, "utf8");
      const content = original.split(marker)[0] + marker + (rows || "- писем нет") + "\n";
      if (content === original) return;
      const temp = record.reportPath + ".dispatch.tmp";
      await writeFile(temp, content); await rename(temp, record.reportPath);
    });
  }
  return { claim, send, report, history, status, claimed, watch, watchReplies, replyDraft, instructions, refreshDispatchReport };
}
export type OutreachBridge = ReturnType<typeof createOutreachBridge>;
