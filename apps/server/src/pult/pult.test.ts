import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseOwnerLimit } from "../agent-ops/money";
import { PultAgent, type Mailbox } from "./agent";
import { execute, moneyText, snapshot, taskActions, type Deps, type Local, type Reply } from "./commands";
import { newPultKey, open, pultKeys, seal, sha256, type PultKeys } from "./crypto";
import { PultService } from "./service";

type Call = { target: string; method: string; path: string; body?: any };
function world(answers: (call: Call) => Reply | Error | undefined) {
  const calls: Call[] = []; let at = 1_800_000_000_000;
  const local: Local = async (target, method, path, body) => { const call = { target, method, path, body }; calls.push(call); const reply = answers(call); if (reply instanceof Error) throw reply; return reply ?? { status: 404, body: { error: "нет" } }; };
  const deps: Deps = { local, now: () => at, sleep: async ms => { at += ms; } };
  return { calls, deps, writes: () => calls.filter(call => call.method !== "GET") };
}
const ok = (body: unknown = {}): Reply => ({ status: 200, body });
const id = "a".repeat(32);

describe("команды пульта", () => {
  it("знает только свой список", async () => {
    const w = world(() => ok());
    for (const name of ["shell", "constructor", "__proto__", "toString"]) expect(await execute(name, {}, id, w.deps)).toMatchObject({ ok: false });
    expect(w.calls).toHaveLength(0);
  });
  it("перезапускает через сервер и ждёт новую операцию лаунчера", async () => {
    let polls = 0;
    const w = world(call => call.target === "launcher" ? ok({ operation: ++polls < 3 ? { id: "old", state: "healthy" } : { id: "new", state: polls < 5 ? "starting" : "healthy" } }) : ok());
    expect(await execute("restart", { service: "snarkroute" }, id, w.deps)).toEqual({ ok: true, text: "SnarkRoute перезапущен и отвечает." });
    expect(w.writes()).toMatchObject([{ target: "server", path: "/api/agent-ops/restart" }]);
  });
  it("поднимает зависший сервер через лаунчер", async () => {
    let asked = false;
    const w = world(call => call.target === "server" ? new Error("timeout") : call.method === "POST" ? (asked = true, ok()) : ok({ operation: asked ? { id: "new", state: "healthy" } : null }));
    expect((await execute("restart", { service: "snarkroute" }, id, w.deps)).ok).toBe(true);
    expect(w.writes().map(call => call.target)).toEqual(["server", "launcher"]);
  });
  it("отказ сервера не обходит через лаунчер", async () => {
    const w = world(call => call.target === "server" ? { status: 409, body: { error: "Сейчас выполняется внешнее действие" } } : ok({ operation: null }));
    expect(await execute("restart", { service: "snarkroute" }, id, w.deps)).toEqual({ ok: false, text: "Сейчас выполняется внешнее действие" });
    expect(w.writes()).toHaveLength(1);
  });
  it("не теряет поручение, когда некому отправить", async () => {
    const w = world(call => call.path.endsWith("/handoff/prepare") ? ok({ taskId: "t-1" }) : call.path.endsWith("/recommendation") ? ok({ recommendation: {} }) : call.path.endsWith("/advanced-executors") ? ok({ executors: [] }) : ok({ tasks: [] }));
    const result = await execute("task.create", { text: "Сделай", send: true }, id, w.deps);
    expect(result.ok).toBe(false); expect(result.text).toContain("Поручение сохранено");
    expect(w.writes()).toHaveLength(1); expect(w.writes()[0].body.idempotencyKey).toBe(`pult:${id}`);
  });
  it("отправляет рекомендованному исполнителю", async () => {
    const w = world(call => call.path.endsWith("/handoff/prepare") ? ok({ taskId: "t-1" }) : call.path.endsWith("/recommendation") ? ok({ recommendation: { recommended: { executor: "codex_cli", model: "m", available: true } } }) : ok({ executors: [{ id: "codex_cli", label: "Codex", models: [{ id: "m", label: "Модель" }] }] }));
    expect(await execute("task.create", { text: "Сделай", send: true }, id, w.deps)).toEqual({ ok: true, text: "В очереди: Codex · Модель." });
    expect(w.writes()[1]).toMatchObject({ path: "/api/agent-ops/tasks/t-1/dispatch", body: { mode: "queue", executor: "codex_cli" } });
  });
  it("проверяет числа до обращения к Мастерской", async () => {
    const w = world(() => ok());
    expect((await execute("limits.policy", { subscription: "codex", enabled: true, five: 101, week: 5 }, id, w.deps)).ok).toBe(false);
    expect((await execute("limits.money", { amount: -1, days: 2 }, id, w.deps)).ok).toBe(false);
    expect((await execute("limits.provider", { provider: "../x", amount: 1 }, id, w.deps)).ok).toBe(false);
    expect((await execute("task.act", { taskId: "../../restart", action: "pause" }, id, w.deps)).ok).toBe(false);
    expect(w.calls).toHaveLength(0);
  });
  it("даёт действие каждой задаче, а не только ждущей отправки", () => {
    const task = (state: string, status: string, kind = "none", more: object = {}) => taskActions({ state, view: { status, action: { kind } }, spec: {}, ...more });
    expect(task("failed", "failed", "journal")).toEqual(["retry", "archive"]);
    expect(task("failed", "failed", "journal", { clientBound: true })).toEqual(["archive"]);
    expect(task("failed", "failed", "dispatch", { spec: { dispatch: "manual" } })).toEqual(["send", "archive"]);
    expect(task("unknown_outcome", "decision", "journal")).toEqual(["accept", "fail", "cancel"]);
    expect(task("paused", "decision", "allow_network")).toEqual(["network", "obsolete"]);
    expect(task("blocked", "decision", "answer")).toEqual(["answer", "cancel"]);
    expect(task("running", "running")).toEqual(["pause", "first", "cancel"]);
    expect(task("verified", "decision", "integrate", { reviews: [{ decision: "accept" }] })).toEqual(["integrate", "rework", "archive"]);
    for (const state of ["queued", "running", "paused", "blocked", "failed", "verified", "cancelled", "awaiting_verification", "unknown_outcome"]) expect(task(state, "decision").length).toBeGreaterThan(0);
  });
  it("повтор упавшей задачи добавляет одну попытку, только если прежние кончились", async () => {
    for (const used of [1, 2]) {
      const w = world(call => call.method === "GET" ? ok({ task: { state: "failed", spec: {} }, taskBudget: { attemptsUsed: used, attemptsLimit: 2 } }) : ok());
      expect((await execute("task.act", { taskId: "t-1", action: "retry" }, id, w.deps)).ok).toBe(true);
      expect(w.writes().map(call => call.path.split("/").at(-1))).toEqual(used === 2 ? ["budget", "resolve"] : ["resolve"]);
      if (used === 2) expect(w.writes()[0].body.budget).toEqual({ maxAttempts: 5 });
    }
  });
  it("разом убирает только неудачи старше недели", async () => {
    const day = (n: number) => new Date(1_800_000_000_000 - n * 86_400_000).toISOString();
    const w = world(call => call.method === "GET" ? ok({ tasks: [{ id: "t-old", state: "failed", updatedAt: day(9) }, { id: "t-new", state: "failed", updatedAt: day(2) }, { id: "t-paused", state: "paused", updatedAt: day(30) }] }) : ok());
    expect((await execute("tasks.sweep", {}, id, w.deps)).text).toContain("убрано: 1");
    expect(w.writes().map(call => call.path)).toEqual(["/api/agent-ops/tasks/t-old/archive"]);
  });
  it("открывает задачу с результатом и причиной", async () => {
    const w = world(call => call.path.endsWith("/text-result") ? ok({ text: "Готовый текст" }) : ok({ task: { state: "verified", reason: "Принято", agentId: "owner", spec: { goal: "Цель" }, attempts: [], reviews: [{ criteria: [{ criterionId: "c", status: "confirmed", reason: "есть" }] }], contract: { criteria: [{ id: "c", description: "Файл готов" }] } } }));
    expect(await execute("task.open", { taskId: "t-1" }, id, w.deps)).toMatchObject({ ok: true, data: { goal: "Цель", result: "Готовый текст", criteria: [{ ok: true, text: "Файл готов" }] } });
  });
  it("пишет лимит словами, которые Мастерская понимает так же", () => {
    for (const [days, period, periodDays] of [[1, "day", 1], [2, "day", 2], [5, "day", 5], [7, "week", 1], [30, "month", 1]] as const) expect(parseOwnerLimit(moneyText(500, days))).toMatchObject({ amount: 500, currency: "RUB", period, periodDays });
  });
  it("не отвечает на изменившийся вопрос", async () => {
    const w = world(call => call.method === "GET" ? ok({ questions: [{ id: "7", question: "Новый текст" }] }) : ok());
    expect((await execute("secretary.answer", { key: "sheet:7", digest: sha256("Старый").slice(0, 16), answer: "да" }, id, w.deps)).ok).toBe(false);
    expect(w.writes()).toHaveLength(0);
    expect((await execute("secretary.answer", { key: "sheet:7", digest: sha256("Новый текст").slice(0, 16), answer: "да" }, id, w.deps)).ok).toBe(true);
    expect(w.writes()[0].body).toEqual({ answer: "да", expectedQuestion: "Новый текст" });
  });
  it("снимает сводку и с мёртвым сервером", async () => {
    const w = world(call => call.target === "launcher" ? ok({ operation: { state: "error", error: "порт занят" } }) : new Error("off"));
    expect(await snapshot(w.deps)).toMatchObject({ server: { up: false, bridge: false, operation: "порт занят" }, tasks: [], questions: [] });
  });
});

describe("почтовый ящик", () => {
  let folder: string, keys: PultKeys;
  beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), "pult-")); keys = await pultKeys(newPultKey()); });
  afterEach(() => rm(folder, { recursive: true, force: true }));
  const command = async (over: object = {}, aad = `cmd:${id}`) => ({ id, blob: await seal(keys, { id, cmd: "task.act", args: { taskId: "t-1", action: "pause" }, exp: 1_800_000_100, ...over }, aad) });
  const agent = (deps: Deps, more: object = {}) => new PultAgent({ keys, deps, journal: folder, mailbox: (async () => { throw new Error("нет"); }) as Mailbox, superseded: async () => false, ...more });

  it("выполняет команду один раз, даже если её доставили снова после перезапуска", async () => {
    const w = world(() => ok());
    expect(await agent(w.deps).handle(await command())).toMatchObject({ ok: true });
    expect(await agent(w.deps).handle(await command())).toMatchObject({ ok: true });
    expect(w.writes()).toHaveLength(1);
  });
  it("не трогает команду, которую ещё выполняет прежний процесс, и не повторяет прерванную", async () => {
    const w = world(() => ok()), box = await command();
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const slow = agent({ ...w.deps, local: async (...args) => { await gate; return w.deps.local(...args); } }, { pid: 1 }).handle(box);
    while (!(await readdir(folder)).length) await new Promise(resolve => setTimeout(resolve, 5));
    expect(await agent(w.deps, { pid: 2, alive: () => true }).handle(box)).toBeUndefined();
    expect(await agent(w.deps, { pid: 2, alive: () => false }).handle(box)).toMatchObject({ ok: false, text: expect.stringContaining("исход неизвестен") });
    release(); await slow; expect(w.writes()).toHaveLength(1);
  });
  it("отбрасывает просроченное, чужое и подменённое", async () => {
    const w = world(() => ok());
    expect(await agent(w.deps).handle(await command({ exp: 1_799_999_000 }))).toMatchObject({ ok: false, text: expect.stringContaining("устарела") });
    const other = "b".repeat(32), stolen = { id: other, blob: (await command()).blob };
    expect(await agent(w.deps).handle(stolen)).toMatchObject({ ok: false });
    const foreign = await seal(await pultKeys(newPultKey()), { id: other }, `cmd:${other}`);
    expect(await agent(w.deps).handle({ id: other, blob: foreign })).toMatchObject({ ok: false });
    expect(await agent(w.deps).handle({ id: "../../x", blob: foreign })).toBeUndefined();
    expect(w.calls).toHaveLength(0);
  });
  it("отдаёт результат следующим обменом и не хранит на хостинге открытого текста", async () => {
    const w = world(() => ok()), sent: any[] = [], box = await command();
    const mailbox: Mailbox = async body => { sent.push(body); return { ok: true, now: 1_800_000_000, viewerAt: 1_800_000_000, commands: sent.length === 1 ? [{ ...box, at: 0 }] : [] }; };
    const one = agent(w.deps, { mailbox }); expect(await one.step()).toBe(0); await one.step();
    expect(await open(keys, sent[1].done[0].blob, `res:${id}`)).toMatchObject({ ok: true });
    expect(JSON.stringify(sent)).not.toContain("Пауза");
  });
});

describe("включение пульта", () => {
  let folder: string; const token = process.env.SNARKROUTE_LAUNCHER_TOKEN;
  beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), "pult-")); process.env.SNARKROUTE_LAUNCHER_TOKEN = "t"; });
  afterEach(async () => { if (token === undefined) delete process.env.SNARKROUTE_LAUNCHER_TOKEN; else process.env.SNARKROUTE_LAUNCHER_TOKEN = token; await rm(folder, { recursive: true, force: true }); });
  it("хостинг получает только отпечатки, новая ссылка отменяет старую, выключение гасит процесс", async () => {
    const inputs: string[] = [], launched: string[] = [];
    const service = new PultService({ directory: folder, remote: async (_script, input) => { inputs.push(input); }, launch: (_directory, instance) => { launched.push(instance); } });
    await service.start(); expect(launched).toHaveLength(0);
    const first = await service.enable(), second = await service.enable();
    expect(first).not.toBe(second); expect(await service.link()).toBe(second);
    for (const link of [first, second]) expect(inputs.join()).not.toContain(link.split("#k=")[1]);
    expect(Object.keys(JSON.parse(inputs[1].replace("<?php exit; ?>", "")))).toEqual(["client", "agent"]);
    expect((await readFile(join(folder, "pult", "instance"), "utf8"))).toBe(launched[1]);
    await service.disable();
    expect(await service.status()).toMatchObject({ enabled: false }); expect(await readFile(join(folder, "pult", "instance"), "utf8")).toBe("off");
    await service.start(); expect(launched).toHaveLength(2);
  });
});
