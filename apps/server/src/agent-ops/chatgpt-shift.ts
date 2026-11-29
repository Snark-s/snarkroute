/**
 * The ChatGPT shift (owner, 29.11.2026: «Да, давай. Но у меня сейчас все автоматизации заполнены. И ChatGPT постоянно
 * останавливается, если его не шпынять»). ChatGPT lives in the cloud: the queue cannot start it, it comes by itself
 * when its one hourly automation wakes it, and reaches the queue through SnarkBridge (identity mcp:snarkbridge-chatgpt).
 *
 * The executor chatgpt_shift therefore does not run a model: it puts the task on a board and waits. ChatGPT takes the
 * next ticket (shift_next), reads and writes files of the task's own folder (shift_read / shift_save) and hands the
 * work in (shift_done); the shared Acceptor then checks it like any other attempt. A ChatGPT that stops halfway costs
 * nothing: every saved file stays in the folder, and after 45 minutes without a word the ticket goes to the next shift
 * with those files listed. The executor is only "available" while a shift has checked in within the last 90 minutes,
 * so work never parks on a ChatGPT that is not coming. Text and analysis only: no shell, no tests, no code changes.
 */
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { CLOUD_PERMISSION_BASE, type ExecutorAdapter, type ExecutorOutcome, type ExecutorProbe, type ExecutorProfile, type ExecutorRunContext } from "./executors";
import type { AgentTask } from "./types";

export const CHATGPT_SHIFT_ID = "chatgpt_shift";
export const CHATGPT_SHIFT_CLIENT = "mcp:snarkbridge-chatgpt";
export const SHIFT_LEASE_MS = 45 * 60_000;
export const SHIFT_PRESENCE_MS = 90 * 60_000;
export const SHIFT_DEADLINE_MS = 4 * 60 * 60_000;
const MAX_FILE = 1_000_000, MAX_READ = 200_000;

export class ShiftRefused extends Error { constructor(readonly code: string, message: string, readonly status = 409) { super(message); } }

type Ticket = {
  id: string; taskId: string; title: string; prompt: string; workdir: string; createdAt: number;
  takenAt?: number; leaseUntil?: number; takes: number; notes: string[];
  settle: (outcome: ExecutorOutcome) => void;
};

export function createChatgptShift(deps: { now?: () => number } = {}) {
  const now = deps.now ?? Date.now;
  const tickets = new Map<string, Ticket>();
  const waiters = new Set<() => void>();
  let lastSeen: number | undefined;
  const wake = () => { for (const fn of [...waiters]) fn(); };
  const free = (t: Ticket) => !t.leaseUntil || t.leaseUntil <= now();

  function inside(t: Ticket, path: unknown): string {
    if (typeof path !== "string" || !path.trim() || path.length > 300 || isAbsolute(path)) throw new ShiftRefused("bad_path", "Нужен относительный путь внутри папки задачи.", 400);
    const full = resolve(t.workdir, path), rel = relative(t.workdir, full);
    if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).some(part => part === ".git" || part === "node_modules")) throw new ShiftRefused("bad_path", "Путь выходит за папку задачи.", 400);
    return full;
  }
  function own(ticketId: unknown): Ticket {
    const t = typeof ticketId === "string" ? tickets.get(ticketId) : undefined;
    if (!t) throw new ShiftRefused("no_ticket", "Такого билета нет: задача уже сдана, отменена или ушла другому исполнителю. Вызови shift_next.", 404);
    if (!t.takenAt) throw new ShiftRefused("not_taken", "Билет не выдан: сначала shift_next.");
    t.leaseUntil = now() + SHIFT_LEASE_MS; // every action renews the lease
    return t;
  }
  async function files(t: Ticket) {
    const out: { path: string; bytes: number }[] = [];
    async function walk(dir: string, depth: number) {
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (out.length >= 200 || entry.name === ".git" || entry.name === "node_modules") continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory() && depth < 4) await walk(full, depth + 1);
        else if (entry.isFile()) out.push({ path: relative(t.workdir, full).split(sep).join("/"), bytes: (await stat(full)).size });
      }
    }
    await walk(t.workdir, 0);
    return out;
  }

  /** The executor side: one ticket per attempt; resolves when ChatGPT hands in, fails, the deadline passes or the task stops. */
  function open(task: AgentTask, prompt: string, workdir: string, signal: AbortSignal, deadlineMs: number): Promise<ExecutorOutcome> {
    return new Promise(resolveOutcome => {
      const id = `s-${randomUUID().slice(0, 12)}`;
      let done = false;
      const finish = (outcome: ExecutorOutcome) => { if (done) return; done = true; clearTimeout(timer); signal.removeEventListener("abort", onAbort); tickets.delete(id); resolveOutcome(outcome); };
      const onAbort = () => finish({ ok: false, failureClass: "cancelled", message: "Задача остановлена; билет смены ChatGPT снят.", externalEffects: "none" });
      const timer = setTimeout(() => finish({ ok: false, failureClass: "model_unavailable", externalEffects: "none",
        message: `Смена ChatGPT не сдала работу за ${Math.round(deadlineMs / 3_600_000)} ч; сохранённые файлы остались в папке задачи.` }), deadlineMs);
      timer.unref?.();
      if (signal.aborted) { done = true; clearTimeout(timer); resolveOutcome({ ok: false, failureClass: "cancelled", message: "Задача остановлена до выдачи билета.", externalEffects: "none" }); return; }
      signal.addEventListener("abort", onAbort, { once: true });
      tickets.set(id, { id, taskId: task.id, title: task.title, prompt, workdir, createdAt: now(), takes: 0, notes: [], settle: finish });
      wake();
    });
  }

  /** ChatGPT checks in and takes the oldest free ticket; waits a little so a task routed by this very check-in is seen. */
  async function next(by: string, waitMs = 20_000) {
    lastSeen = now();
    const pick = () => [...tickets.values()].filter(free).sort((a, b) => a.createdAt - b.createdAt)[0];
    let t = pick();
    if (!t && waitMs > 0) {
      await new Promise<void>(done => { const fn = () => { waiters.delete(fn); clearTimeout(timer); done(); }; const timer = setTimeout(fn, waitMs); timer.unref?.(); waiters.add(fn); });
      t = pick();
    }
    if (!t) return { ticket: null, note: "Работы для смены нет. Закончи запуск." };
    const resumed = t.takes > 0;
    t.takes++; t.takenAt = now(); t.leaseUntil = now() + SHIFT_LEASE_MS;
    t.notes.push(`${new Date(now()).toISOString()} выдан ${by}${resumed ? " повторно (прошлая смена не сдала)" : ""}`);
    return { ticket: { id: t.id, taskId: t.taskId, title: t.title, resumed, leaseMinutes: SHIFT_LEASE_MS / 60_000 },
      instructions: [
        "Ты исполнитель общей очереди SnarkRoute. Ниже поручение и критерии приёмки; результат проверит независимый Приёмщик.",
        "Файлы задачи — только через shift_read/shift_save (пути относительно папки задачи). Кода не запускаешь, тестов нет.",
        "Сохраняй результат файлами по ходу работы: если запуск прервётся, следующая смена продолжит с них.",
        "Когда всё сделано — shift_done {ticket_id, summary}. Если задача тебе не под силу — shift_fail с причиной.",
        resumed ? "Это ПРОДОЛЖЕНИЕ: прошлая смена не сдала билет. Сначала прочитай уже сохранённые файлы, не начинай заново." : ""].filter(Boolean).join("\n"),
      prompt: t.prompt, files: await files(t) };
  }

  async function read(ticketId: unknown, path: unknown) {
    const t = own(ticketId), full = inside(t, path);
    const size = (await stat(full).catch(() => { throw new ShiftRefused("no_file", "Файла нет.", 404); })).size;
    const text = (await readFile(full, "utf8")).slice(0, MAX_READ);
    return { path, bytes: size, truncated: size > MAX_READ, text };
  }
  async function save(ticketId: unknown, path: unknown, content: unknown) {
    const t = own(ticketId), full = inside(t, path);
    if (typeof content !== "string" || Buffer.byteLength(content) > MAX_FILE) throw new ShiftRefused("bad_content", "Нужен текст до 1 МБ.", 400);
    await mkdir(dirname(full), { recursive: true }); await writeFile(full, content);
    return { path, bytes: Buffer.byteLength(content), leaseMinutes: SHIFT_LEASE_MS / 60_000 };
  }
  function doneTicket(ticketId: unknown, summary: unknown, model: unknown) {
    const t = own(ticketId);
    if (typeof summary !== "string" || summary.trim().length < 20) throw new ShiftRefused("bad_summary", "Нужен итог от 20 символов: что сделано и где лежит результат.", 400);
    const name = typeof model === "string" && model.trim() ? model.trim().slice(0, 60) : "модель не названа";
    t.settle({ ok: true, message: "Смена ChatGPT сдала работу; её проверит Приёмщик.", summary: summary.slice(0, 12_000), model: `ChatGPT через SnarkBridge (${name}; со слов клиента)`, provider: "chatgpt_bridge", externalEffects: "none" });
    return { handedIn: t.taskId, next: "Возьми следующий билет: shift_next." };
  }
  function failTicket(ticketId: unknown, reason: unknown) {
    const t = own(ticketId);
    t.settle({ ok: false, failureClass: "model_unavailable", message: `Смена ChatGPT отказалась: ${String(reason ?? "без причины").slice(0, 2000)}`, externalEffects: "none" });
    return { returned: t.taskId };
  }

  return {
    open, next, read, save, done: doneTicket, fail: failTicket,
    present: () => lastSeen !== undefined && now() - lastSeen < SHIFT_PRESENCE_MS,
    lastSeenAt: () => lastSeen === undefined ? undefined : new Date(lastSeen).toISOString(),
    board: () => [...tickets.values()].map(t => ({ id: t.id, taskId: t.taskId, title: t.title, takes: t.takes, taken: !free(t), notes: t.notes.slice(-5) }))
  };
}
export type ChatgptShift = ReturnType<typeof createChatgptShift>;
/** One board for the whole server: the queue's executor and the bridge routes meet here. */
export const chatgptShift: ChatgptShift = createChatgptShift();

export class ChatgptShiftExecutor implements ExecutorAdapter {
  readonly id = CHATGPT_SHIFT_ID;
  readonly label = "ChatGPT через SnarkBridge (смена по расписанию)";
  // After Codex and Claude (order 3): code stays with them; text and analysis go here while they are closed.
  readonly profile: ExecutorProfile = { kinds: ["analysis", "text"], editsFiles: true, shell: false, maxContextTokens: 120_000, quality: "high", pause: "none",
    costTier: "subscription", order: 3, permissionBase: CLOUD_PERMISSION_BASE, web: true };
  constructor(private readonly shift: ChatgptShift = chatgptShift) {}
  async probe(): Promise<ExecutorProbe> {
    const present = this.shift.present(), seen = this.shift.lastSeenAt();
    return { installed: true, authenticated: present, checkedAt: new Date().toISOString(), source: "SnarkBridge: отметки смены ChatGPT (shift_next)", model: "ChatGPT",
      detail: present ? `смена ChatGPT на связи (последняя отметка ${seen})` : seen ? `смена ChatGPT не отмечалась с ${seen}; задачи ей не даются` : "смена ChatGPT ещё ни разу не выходила на связь" };
  }
  resourceRequest(): ReturnType<ExecutorAdapter["resourceRequest"]> { return { class: "light", cpuSlots: 1, ramMiB: 64 }; }
  async run(context: ExecutorRunContext): Promise<ExecutorOutcome> {
    if (!context.workdir) return { ok: false, failureClass: "process", message: "У задачи нет рабочей папки: смене ChatGPT некуда сдавать файлы.", externalEffects: "none" };
    await mkdir(context.workdir, { recursive: true });
    context.log(`Задача выложена на доску смены ChatGPT; ждём, пока её возьмёт автоматизация через SnarkBridge (до ${SHIFT_DEADLINE_MS / 3_600_000} ч).`);
    return this.shift.open(context.task, context.prompt, context.workdir, context.signal, Math.min(context.timeoutMs || SHIFT_DEADLINE_MS, SHIFT_DEADLINE_MS));
  }
}
