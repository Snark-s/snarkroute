import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRegistry } from "../agent-ops/agents";
import { AgentMail } from "../agent-ops/mail";
import { AgentOpsStore } from "../agent-ops/store";
import type { AgentTask, TaskSpec } from "../agent-ops/types";
import type { AgentTaskService } from "../agent-ops/tasks";
import { SecretaryDiscussions, taskDiscussionKey, type DiscussionState } from "./discussions";

const dirs: string[] = [];
const stores: AgentOpsStore[] = [];
afterEach(async () => { for (const store of stores.splice(0)) await store.flush(); for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "secretary-dialogue-")); dirs.push(dir);
  const store = new AgentOpsStore(dir), registry = new AgentRegistry([dir]), mail = new AgentMail({ store }); await mail.init();
  stores.push(store);
  registry.app("tove", "Шорёк");
  const rows = [{ id: "171", date: "", agent: "Шорёк", question: "ADAF 2027: разрешить международные компиляции?", suggestions: "Да / нет", note: "Материалы: международная компиляция включает показ в зарубежных подборках.", answer: "", closed: false }, { id: "172", date: "", agent: "Шорёк", question: "Другая задача?", suggestions: "", note: "", answer: "", closed: false }];
  const inbox = { questions: vi.fn(async () => ({ questions: rows, pending: rows.filter(q => !q.answer).length, checkedAt: "now" })), answer: vi.fn(async (id: string, answer: string) => { rows.find(q => q.id === id)!.answer = answer; return { questions: rows, pending: rows.filter(q => !q.answer).length, checkedAt: "now" }; }) };
  const tasks = new Map<string, AgentTask>();
  const submit = vi.fn(async (_identity: unknown, spec: TaskSpec) => {
    const existing = [...tasks.values()].find(t => t.spec.idempotencyKey === spec.idempotencyKey); if (existing) return { task: existing };
    const id = `t-20261109-${String(tasks.size + 1).padStart(8, "0")}`;
    const task = { id, spec, workdir: spec.workspace, state: "queued", agentId: "app:secretary", attempts: [], reason: "В очереди", chain: { rootTaskId: id }, effects: [], excludedExecutors: {} } as unknown as AgentTask; tasks.set(id, task); return { task };
  });
  const taskService = { get: (id: string) => tasks.get(id), list: () => [...tasks.values()], submit, events: async () => [], resolve: vi.fn(async (id: string) => { tasks.get(id)!.state = "queued"; return tasks.get(id)!; }) } as unknown as AgentTaskService;
  let state: DiscussionState = {}, clock = Date.now();
  const readSource = vi.fn(async (url: string) => `Проверенный документ ${url}: международная компиляция означает международную программу показов, а не получение авторских прав на весь фильм.`);
  const grants = [{ id: "og-20261222-abcdef12", agentId: "mcp:helper", agentLabel: "Помощник", scopes: ["tasks.control_any"], reason: "Остановить зависшие задачи", ttlMinutes: 60, createdAt: "2026-12-22T10:00:00Z", code: "4417" }];
  const operations = [{ digest: "ac".repeat(32), client: "chatgpt", operation: "process_start", summary: "run export.exe --token=sk-abcdefghijklmnopqrstuvwxyz123456", reason: "Запуск программы", at: "2026-12-22T10:00:00Z" }];
  const deps = { grants: () => grants, bridge: () => operations, store, registry, mail, tasks: taskService, inbox, sandbox: dir, readSource, now: () => clock, save: () => store.writeState("secretary", { discussions: state }), reports: () => [] };
  let service = new SecretaryDiscussions(deps, state);
  const restart = async () => { state = (await store.readState<{ discussions: DiscussionState }>("secretary", { discussions: {} })).discussions; service = new SecretaryDiscussions(deps, state); return service; };
  const finish = async (reply: unknown, key = "sheet:171") => {
    await service.tick();
    const discussion = await service.get(key); const turn = discussion.turns.at(-1)!; const task = tasks.get(turn.taskId!)!;
    await writeFile(join(task.workdir!, "reply.json"), JSON.stringify(reply)); task.state = "verified"; await service.tick();
  };
  return { grants, operations, dir, store, registry, mail, inbox, rows, tasks, submit, taskService, readSource, advance: (ms: number) => { clock += ms; }, owner: registry.owner(), get service() { return service; }, finish, restart };
}

describe("Secretary decision discussions", () => {
  it("uses actual question context and keeps tentative discussion separate from decisions", async () => {
    const f = await fixture();
    await f.service.post("sheet:171", f.owner, { text: "Что это значит? Наверное, да", requestKey: "m1" });
    await f.service.tick();
    const goal = f.submit.mock.calls[0][1].goal;
    expect(goal).toContain("ADAF 2027"); expect(goal).toContain("зарубежных подборках");
    await f.finish({ answer: "Это разрешение на включение фильма в международные подборки. Нужно проверить территорию и срок лицензии." });
    const d = await f.service.get("sheet:171");
    expect(d.messages.map(m => m.role)).toEqual(["owner", "secretary"]);
    expect(d.decision).toBeUndefined(); expect(f.inbox.answer).not.toHaveBeenCalled();
    await expect((await f.restart()).get("sheet:171")).resolves.toMatchObject({ messages: d.messages });
  });

  it("discusses a power of attorney and a bridge request, but words never grant them", async () => {
    const f = await fixture();
    for (const [key, words] of [["grant:og-20261222-abcdef12", "tasks.control_any"], ["bridge:" + "ac".repeat(32), "process_start"]] as const) {
      await f.service.post(key, f.owner, { text: "Чем я рискую?", requestKey: "risk" }); await f.service.tick();
      const goal = f.submit.mock.calls.at(-1)![1].goal; expect(goal).toContain(words); expect(goal).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456"); expect(goal).not.toContain("4417");
      await f.finish({ answer: "Агент сможет остановить чужие задачи.", autonomy: { action: "continue_task", answer: "Разрешаю", rationale: "ок", evidence: ["question"] } }, key);
      expect((await f.service.get(key)).messages.map(message => message.role)).toEqual(["owner", "secretary"]);
      await expect(f.service.post(key, f.owner, { text: "Реши сама", requestKey: "auto", kind: "autonomy" })).rejects.toMatchObject({ status: 403 });
      const d = await f.service.get(key); await expect(f.service.decide(key, f.owner, { answer: "да", expectedQuestion: d.question.question })).rejects.toMatchObject({ status: 409 });
      expect((await f.service.get(key)).decision).toBeUndefined();
    }
    f.grants.length = 0; f.operations.length = 0; // decided by the buttons or expired: the conversation stays readable, new words are refused
    expect((await (await f.restart()).get("grant:og-20261222-abcdef12")).messages).toHaveLength(2); await expect(f.service.post("grant:og-20261222-abcdef12", f.owner, { text: "Ещё", requestKey: "late" })).rejects.toMatchObject({ status: 409 });
    await expect(f.service.get("bridge:" + "ad".repeat(32))).rejects.toMatchObject({ status: 409 });
  });

  it("persists before returning, deduplicates requests, and isolates simultaneous questions", async () => {
    const f = await fixture();
    await Promise.all([f.service.post("sheet:171", f.owner, { text: "Подробности", requestKey: "same" }), f.service.post("sheet:172", f.owner, { text: "Почему?", requestKey: "same" })]);
    await f.service.post("sheet:171", f.owner, { text: "Подробности", requestKey: "same" });
    await f.service.tick();
    expect(f.submit).toHaveBeenCalledTimes(2);
    await expect(f.service.post("sheet:171", f.owner, { text: "Другой текст", requestKey: "same" })).rejects.toMatchObject({ status: 409 });
    await f.finish({ answer: "Объяснение ADAF" });
    expect((await f.service.get("sheet:172")).messages.some(m => m.text.includes("ADAF"))).toBe(false);
    const saved = JSON.parse(await readFile(join(f.dir, "secretary.json"), "utf8"));
    expect(Object.keys(saved.discussions)).toHaveLength(2);
  });

  it("requests the responsible agent through shared mail, records its real reply and resumes", async () => {
    const f = await fixture();
    await f.service.post("sheet:171", f.owner, { text: "Попроси автора уточнить срок", requestKey: "ask", askAgent: true });
    await f.service.tick();
    let d = await f.service.get("sheet:171");
    expect(d.turns[0].status).toBe("waiting_agent");
    const letter = f.mail.inbox(f.registry.app("tove", "Шорёк"))[0];
    expect(letter.body).toContain("уточнить срок");
    await f.mail.send(f.registry.app("tove", "Шорёк"), { to: "app:secretary", replyTo: letter.id, subject: "Условия", body: "В исходном документе срок — один год." });
    await f.service.tick();
    d = await f.service.get("sheet:171");
    expect(d.messages.some(m => m.role === "agent" && m.text.includes("один год"))).toBe(true);
    expect(f.submit.mock.calls.at(-1)![1].goal).toContain("один год");
    expect(f.inbox.answer).not.toHaveBeenCalled();
  });

  it("commits only an explicit decision, keeps its discussion link, and delivers once across restarts", async () => {
    const f = await fixture();
    const input = { answer: "Отказать в международной компиляции", expectedQuestion: f.rows[0].question };
    await Promise.all([f.service.decide("sheet:171", f.owner, input), f.service.decide("sheet:171", f.owner, input)]);
    await (await f.restart()).decide("sheet:171", f.owner, input);
    const d = await f.service.get("sheet:171");
    expect(f.inbox.answer).toHaveBeenCalledTimes(1);
    expect(f.mail.inbox(f.registry.app("tove", "Шорёк"))).toHaveLength(1);
    expect(d.decision).toMatchObject({ by: "owner", answer: input.answer, delivery: "delivered" });
    expect(d.decision?.discussionUrl).toContain("sheet%3A171");
    await expect(f.service.decide("sheet:171", f.owner, { ...input, answer: "Да" })).rejects.toMatchObject({ status: 409 });
  });

  it("refuses stale cards and autonomous owner-only/legal decisions", async () => {
    const f = await fixture();
    await expect(f.service.decide("sheet:171", f.owner, { answer: "Да", expectedQuestion: "старый вопрос" })).rejects.toMatchObject({ status: 409 });
    await f.service.post("sheet:171", f.owner, { text: "Реши сама", requestKey: "auto", kind: "autonomy" });
    await f.finish({ answer: "Рекомендую согласиться", autonomy: { action: "continue_task", answer: "Да", rationale: "Безопасно", evidence: ["question"] } });
    expect((await f.service.get("sheet:171")).decision).toBeUndefined();
    expect((await f.service.get("sheet:171")).messages.at(-1)?.text).toMatch(/полномоч|владельц/i);
    expect(f.inbox.answer).not.toHaveBeenCalled();
  });

  it("exposes executor waiting/error state and recovers a persisted queued turn", async () => {
    const f = await fixture();
    await f.service.post("sheet:171", f.owner, { text: "Проверь условия", requestKey: "recover" });
    await f.service.tick();
    let d = await f.service.get("sheet:171"); f.tasks.get(d.turns[0].taskId!)!.state = "waiting_executor";
    await (await f.restart()).tick();
    d = await f.service.get("sheet:171"); expect(d.turns[0].detail).toContain("В очереди");
    f.tasks.get(d.turns[0].taskId!)!.state = "failed"; await f.service.tick();
    expect((await f.service.get("sheet:171")).turns[0].status).toBe("error");
    expect(f.inbox.answer).not.toHaveBeenCalled();
  });

  it("returns one own technical failure to the queue, but never retries quality, manual, cancelled, or unknown outcomes", async () => {
    const f = await fixture();
    await f.service.post("sheet:171", f.owner, { text: "Проверь отказ", requestKey: "technical-recovery" });
    await f.service.tick();
    const d = await f.service.get("sheet:171"), task = f.tasks.get(d.turns[0].taskId!)!;
    task.attempts = [{ n: 1, executor: "jabberwock", outcome: "failed", failureClass: "process", startedAt: "now", endedAt: "now" }] as never;
    task.state = "failed"; task.reason = "Сбой процесса";
    await f.service.tick();
    expect((await f.service.get("sheet:171")).turns[0]).toMatchObject({ status: "responding", recoveryAttempts: 1 });
    expect(f.taskService.resolve).toHaveBeenCalledWith(task.id, expect.objectContaining({ id: "app:secretary" }), "continue", expect.stringContaining("Технический отказ"));
    expect(task.spec.acceptance).toEqual([
      "Ответ объясняет конкретный вопрос и последнее сообщение владельца, опирается на полный context.json (его нужно прочитать из рабочей папки), честно отмечает пробелы и содержит источники для фактических утверждений.",
      "reply.json — корректный JSON с непустым answer; обсуждение не объявлено окончательным решением."
    ]);
    expect(task.spec.budget).toEqual({ wallMinutes: 8, subscriptionRuns: 3 });
    expect(task.spec.idempotencyKey).toContain("secretary:discussion:");
    expect(task.spec.inputs).toEqual(["context.json"]);
    expect(task.spec.executor).toBeUndefined();
    expect(task.excludedExecutors.jabberwock).toContain("технический отказ");

    // The recovery marker is persisted with the discussion, so a restart cannot
    // turn the same failed attempt into a second Secretary-level retry.
    await (await f.restart()).tick();
    task.state = "failed";
    task.attempts = [{ n: 1, executor: "jabberwock", outcome: "failed", failureClass: "process", startedAt: "now", endedAt: "now" }] as never;
    await f.service.tick();
    expect((await f.service.get("sheet:171")).turns[0].status).toBe("error");
    expect(f.taskService.resolve).toHaveBeenCalledTimes(1);

    task.state = "failed"; task.attempts = [{ n: 2, executor: "codex_cli", outcome: "succeeded", startedAt: "now", endedAt: "now" }] as never;
    task.reason = "Приёмщик отклонил ответ по качеству";
    await f.service.tick();
    expect((await f.service.get("sheet:171")).turns[0].status).toBe("error");
    expect(f.taskService.resolve).toHaveBeenCalledTimes(1);

    const f2 = await fixture();
    await f2.service.post("sheet:171", f2.owner, { text: "Не повторяй исход", requestKey: "no-retry" });
    await f2.service.tick();
    const d2 = await f2.service.get("sheet:171"), task2 = f2.tasks.get(d2.turns[0].taskId!)!;
    task2.spec.dispatch = "manual"; task2.state = "failed";
    task2.attempts = [{ n: 1, executor: "codex_cli", outcome: "failed", failureClass: "process", startedAt: "now", endedAt: "now" }] as never;
    await f2.service.tick();
    expect((await f2.service.get("sheet:171")).turns[0].status).toBe("error");
  });

  it("writes a complete context before submit and keeps context-read failures terminal", async () => {
    const f = await fixture();
    await f.service.post("sheet:171", f.owner, { text: "Проверь доступ к контексту", requestKey: "context-contract" });
    await f.service.tick();
    const d = await f.service.get("sheet:171"), task = f.tasks.get(d.turns[0].taskId!)!;
    const context = JSON.parse(await readFile(join(task.workdir!, "context.json"), "utf8"));
    expect(context.question.question).toContain("ADAF 2027");
    expect(task.spec.permissions).toEqual({ fileWrite: true, shell: "none", network: false });
    expect(task.spec.constraints).toEqual(expect.arrayContaining([expect.stringContaining("Не менять context.json")]));

    task.state = "failed";
    task.reason = "Не удалось прочитать context.json";
    task.attempts = [{ n: 1, executor: "codex_cli", outcome: "failed", failureClass: "verification", startedAt: "now", endedAt: "now" }] as never;
    await f.service.tick();
    expect((await f.service.get("sheet:171")).turns[0].status).toBe("error");
    expect(f.taskService.resolve).not.toHaveBeenCalled();
  });

  it("actually reads requested primary sources and passes observations to a new verified step", async () => {
    const f = await fixture();
    await f.service.post("sheet:171", f.owner, { text: "Проверь первоисточник", requestKey: "sources" });
    await f.finish({ answer: "Проверяю первоисточник", readSources: ["https://festival.example/rules"] });
    expect(f.readSource).toHaveBeenCalledWith("https://festival.example/rules");
    expect(f.submit).toHaveBeenCalledTimes(2);
    const d = await f.service.get("sheet:171");
    const context = JSON.parse(await readFile(join(f.tasks.get(d.turns[0].taskId!)!.workdir!, "context.json"), "utf8"));
    expect(context.sources.some((s: any) => s.text?.includes("не получение авторских прав"))).toBe(true);
    await f.finish({ answer: "По прочитанным условиям речь идёт о программе показов. [Условия](https://festival.example/rules)" });
    expect((await f.service.get("sheet:171")).turns[0].status).toBe("completed");
    expect(f.inbox.answer).not.toHaveBeenCalled();
  });

  it("reports unavailable agents honestly and can read saved history while the registry is offline", async () => {
    const f = await fixture(); f.rows[0].agent = "незарегистрированный автор";
    await f.service.post("sheet:171", f.owner, { text: "Уточни условие у автора", requestKey: "unavailable", askAgent: true });
    await f.service.tick();
    expect((await f.service.get("sheet:171")).messages.some(m => m.text.includes("зарегистрированный адрес недоступен"))).toBe(true);
    f.inbox.questions.mockRejectedValue(new Error("offline"));
    expect((await (await f.restart()).get("sheet:171")).messages[0].text).toContain("Уточни");
  });

  it("reconciles a registry write whose response was lost, without repeating executor delivery", async () => {
    const f = await fixture(); let lost = true;
    f.inbox.answer.mockImplementation(async (id, answer) => { f.rows.find(q => q.id === id)!.answer = answer; if (lost) { lost = false; throw new Error("response lost"); } return { questions: f.rows, pending: 1, checkedAt: "now" }; });
    const input = { answer: "Нет", expectedQuestion: f.rows[0].question };
    await expect(f.service.decide("sheet:171", f.owner, input)).rejects.toThrow("response lost");
    f.advance(3000);
    await (await f.restart()).tick();
    expect((await f.service.get("sheet:171")).decision?.delivery).toBe("delivered");
    expect(f.mail.inbox(f.registry.app("tove", "Шорёк"))).toHaveLength(1);
    await f.service.decide("sheet:171", f.owner, input);
    expect(f.mail.inbox(f.registry.app("tove", "Шорёк"))).toHaveLength(1);
  });

  it("requires a separate answer to each independent issue and transmits the aggregate once", async () => {
    const f = await fixture();
    await f.service.post("sheet:171", f.owner, { text: "Раздели вопросы", requestKey: "split" });
    await f.finish({ answer: "Здесь два независимых решения", brief: { required: "Два решения", why: "Разные условия", options: [], recommendation: "Рассмотреть отдельно", issues: [{ id: "rights", title: "Права", why: "Авторство", options: [], recommendation: "Проверить" }, { id: "tour", title: "Компиляции", why: "Показы", options: [], recommendation: "Ограничить" }] } });
    const input = { answer: "Принять с ограничениями", expectedQuestion: f.rows[0].question };
    await expect(f.service.decide("sheet:171", f.owner, input)).rejects.toMatchObject({ status: 409 });
    await f.service.savePart("sheet:171", f.owner, "rights", "Права подтверждены");
    await f.service.savePart("sheet:171", f.owner, "tour", "Запретить компиляции");
    await f.service.decide("sheet:171", f.owner, input); await f.service.decide("sheet:171", f.owner, input);
    expect(f.rows[0].answer).toContain("Права: Права подтверждены"); expect(f.rows[0].answer).toContain("Компиляции: Запретить компиляции");
    expect(f.inbox.answer).toHaveBeenCalledTimes(1);
  });

  it("can autonomously resume its own read-only fact task with real evidence, without granting owner powers", async () => {
    const f = await fixture(), id = "t-20261109-abcdef01", workdir = join(f.dir, "original"); await mkdir(workdir);
    await writeFile(join(workdir, "answer.md"), "Длительность видео: 181 секунда. Проверено по метаданным.");
    f.tasks.set(id, { id, agentId: "app:secretary", state: "blocked", reason: "Нужна длительность видео", ownerReason: "unobtainable_info", spec: { goal: "Установить длительность видео", permissions: { fileWrite: false, shell: "none", network: false } }, workdir, attempts: [], effects: [] } as unknown as AgentTask);
    await f.service.post(`task:${id}`, f.owner, { text: "Реши сама", requestKey: "safe-auto", kind: "autonomy" });
    await f.finish({ answer: "Длительность установлена по метаданным", autonomy: { action: "continue_task", answer: "181 секунда", rationale: "Есть исходные метаданные, только чтение", evidence: ["artifact:answer.md"] } }, `task:${id}`);
    expect((await f.service.get(`task:${id}`)).decision).toMatchObject({ by: "app:secretary", answer: "181 секунда", delivery: "delivered" });
    expect(f.taskService.resolve).toHaveBeenCalledTimes(1);
  });

  it("keeps a new owner question from the same task separate from its previous decision", async () => {
    const f = await fixture(), id = "t-20261109-abcdef01";
    const original = { id, updatedAt: "2026-11-09T10:00:00Z", ownerQuestionAt: "2026-11-09T10:00:00Z", agentId: "app:tove", state: "blocked", reason: "Первый выбор?", ownerReason: "owner_decision", spec: { goal: "Исходная задача с несколькими решениями" }, attempts: [], effects: [] } as unknown as AgentTask;
    f.tasks.set(id, original); const first = taskDiscussionKey(original);
    original.updatedAt = "2026-11-09T10:00:30Z"; expect(taskDiscussionKey(original)).toBe(first);
    await f.service.decide(first, f.owner, { answer: "Первый ответ", expectedQuestion: original.reason });
    original.state = "blocked"; original.reason = "Следующий выбор?"; original.ownerQuestionAt = original.updatedAt = "2026-11-09T10:01:00Z";
    const second = taskDiscussionKey(original); expect(second).not.toBe(first);
    await f.service.post(second, f.owner, { text: "Объясни второй вопрос", requestKey: "second-question" });
    expect((await f.service.get(second)).decision).toBeUndefined();
    expect((await f.service.get(first)).decision?.answer).toBe("Первый ответ");
    expect(f.service.list()).toHaveLength(2);
  });

  it("handles an agent timeout without guessing and preserves a late reply in the same discussion", async () => {
    const f = await fixture();
    await f.service.post("sheet:171", f.owner, { text: "Уточни срок", requestKey: "late", askAgent: true }); await f.service.tick();
    const letter = f.mail.inbox(f.registry.app("tove", "Шорёк"))[0];
    f.advance(11 * 60_000); await f.service.tick();
    expect((await f.service.get("sheet:171")).messages.some(m => m.text.includes("не поступил за 10 минут"))).toBe(true);
    await f.finish({ answer: "Срок в доступных данных не указан, ответ автора пока не получен." });
    await f.mail.send(f.registry.app("tove", "Шорёк"), { to: "app:secretary", replyTo: letter.id, subject: "Поздний ответ", body: "Нашёл первоисточник: срок 12 месяцев." });
    await f.service.tick(); await f.service.tick();
    expect((await f.service.get("sheet:171")).messages.filter(m => m.role === "agent")).toHaveLength(1);
    expect(f.inbox.answer).not.toHaveBeenCalled();
  });
});
