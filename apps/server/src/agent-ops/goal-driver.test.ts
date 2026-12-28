import { describe, expect, it } from "vitest";
import { FACTORY_DOWN_HOLD, GoalDriver, codeStageTask, outsideStepQuality, codeStepQuality, goalRoute, ownerQuestionFromAnswer, stagePrompt, trailingFailures } from "./goal-driver";
import { ApiAgentExecutor } from "./api-executor";
import { ClaudeCodeExecutor, CodexExecutor, LocalRouteExecutor, OpenCodeExecutor } from "./executors";
import { rankExecutors } from "./router";
import type { GoalView } from "./goals";
import type { AgentIdentity, AgentTask } from "./types";

// 12.11.2026: nine active goals, zero stages, nobody to start them. The driver is Tove's push.
const NOW = Date.parse("2026-11-12T20:00:00Z");
const who = (id: string) => ({ id, kind: "app", policy: { level: 3 } }) as unknown as AgentIdentity;
type Stage = GoalView["stages"][number];
const stage = (id: string, state: AgentTask["state"], hoursAgo = 10, reason = "r"): Stage => ({ id, title: id, state, reason, after: [], agentId: "app:tove", updatedAt: new Date(NOW - hoursAgo * 3_600_000).toISOString() });
const goal = (id: string, over: Partial<GoalView> = {}): GoalView => ({ id, title: `Цель ${id}`, description: "Критерий: тест проходит.", source: "agent", createdBy: "x", assignee: "x", state: "active", priority: 50,
  createdAt: "2026-11-11T00:00:00Z", updatedAt: "2026-11-11T00:00:00Z", stages: [], progress: {} as never, ...over });

function fixture(goals: GoalView[], answers: Record<string, string> = {}, extra: Partial<ConstructorParameters<typeof GoalDriver>[0]> = {}) {
  const submitted: Array<{ goalId: string; route: string; content: string; key: string }> = [], asked: Array<{ id: string; input: any }> = [], measured: Array<{ id: string; input: any }> = [];
  const driver = new GoalDriver({ ...extra, reader: who("owner"), driver: who("app:tove"), now: () => NOW,
    goals: { list: () => goals, ask: async (id: string, _i: AgentIdentity, input: unknown) => { asked.push({ id, input }); return goals[0]; },
      measure: async (id: string, _i: AgentIdentity, input: any) => { measured.push({ id, input }); return goals[0]; } } as never,
    task: id => ({ id, workdir: `w/${id}` }) as AgentTask, answer: async task => answers[task.id],
    submit: async (g, route, content, key) => { submitted.push({ goalId: g.id, route, content, key }); return { taskId: `t-${g.id}` }; } });
  return { driver, submitted, asked, measured };
}

describe("goal driver (Tove pushes every goal)", () => {
  it("parses only allowed owner questions from answer.md", () => {
    expect(ownerQuestionFromAnswer("готово\nНУЖЕН ВЛАДЕЛЕЦ: owner_decision: Выбрать А или Б?"))
      .toEqual({ reason: "owner_decision", question: "Выбрать А или Б?" });
    expect(ownerQuestionFromAnswer("НУЖЕН ВЛАДЕЛЕЦ: техническая_ошибка: это не вопрос")).toBeUndefined();
  });
  it("starts one stage per pass, for the most urgent goal without a running stage", async () => {
    const f = fixture([goal("low", { priority: 10 }), goal("busy", { priority: 90, stages: [stage("t1", "running")] }), goal("top", { priority: 70 })]);
    const pass = await f.driver.tick();
    expect(pass.started).toMatchObject({ goalId: "top", taskId: "t-top" });
    expect(f.submitted).toHaveLength(1);
    expect(pass.skipped).toEqual(expect.arrayContaining([{ goalId: "busy", why: "этап уже идёт" }, { goalId: "low", why: "в этом такте уже начат другой шаг" }]));
  });

  it("leaves alone a goal that waits for the owner's word and was never started, a Factory goal and an open question", async () => {
    const f = fixture([goal("word", { description: "Очередь: запуск по слову владельца." }), goal("limit", { description: "Критерий…\nЖдёт: лимит Claude 17.11." }),
      goal("factory", { title: "15. Фабрика сама находит источники дохода" }), goal("asked", { ownerQuestion: { reason: "owner_decision", text: "?", at: "", by: "" } })]);
    const pass = await f.driver.tick();
    expect(pass.started).toBeUndefined();
    expect(pass.skipped.map(s => s.goalId).sort()).toEqual(["asked", "factory", "limit", "word"]);
  });

  it("a Factory goal is never handed to Buzha: it waits for the Factory (owner, 09.12.2026)", async () => {
    const factory = goal("factory", { title: "15. Фабрика сама находит источники дохода" });
    const down = fixture([factory], {}, { factoryAlive: async () => false });
    const pass = await down.driver.tick();
    expect(pass.started).toBeUndefined();
    expect(down.submitted).toHaveLength(0);
    expect(pass.skipped).toEqual([{ goalId: "factory", why: FACTORY_DOWN_HOLD }]);
    const up = fixture([factory], {}, { factoryAlive: async () => true });
    expect((await up.driver.tick()).skipped).toEqual([{ goalId: "factory", why: "цель ведёт сама Фабрика (D-08)" }]);
    const broken = fixture([factory], {}, { factoryAlive: async () => { throw new Error("refused"); } });
    expect((await broken.driver.tick()).started).toBeUndefined();
  });

  it("a waiting goal that already has stages is driven: someone started it", async () => {
    const f = fixture([goal("word", { description: "по слову владельца", stages: [stage("t1", "verified")] })]);
    expect((await f.driver.tick()).started?.goalId).toBe("word");
    const measured = fixture([goal("m", { description: "по слову владельца", measures: [{ id: "a", label: "аватар", done: true, checkedAt: "", source: "url", by: "x" }, { id: "b", label: "3 работы", done: false, checkedAt: "", source: "url", by: "x" }] })]);
    expect((await measured.driver.tick()).started?.goalId).toBe("m");
  });

  it("after failures it pauses 2, 4, 8 hours and the next step must change the method", async () => {
    const recent = fixture([goal("g", { stages: [stage("t1", "failed", 1)] })]);
    expect((await recent.driver.tick()).skipped[0].why).toMatch(/пауза после неудачи \(2 ч\)/);
    const two = fixture([goal("g", { stages: [stage("t1", "failed", 10), stage("t2", "failed", 3)] })]);
    expect((await two.driver.tick()).skipped[0].why).toMatch(/\(4 ч\)/);
    const later = fixture([goal("g", { stages: [stage("t1", "failed", 10), stage("t2", "failed", 5, "Browser action not dispatched")] })]);
    await later.driver.tick();
    expect(later.submitted[0].content).toMatch(/Подряд не принято этапов: 2/);
    expect(later.submitted[0].content).toContain("Browser action not dispatched");
    expect(later.submitted[0].key).toBe("goal-driver:g:3:t2");
  });

  it("records a condition proved by an accepted stage of the goal, and only such a condition", async () => {
    // 14–19.11.2026: goal 4 was proved three times by accepted stages, its measure stayed at «2 из 3» for six days.
    const measures = [{ id: "works", label: "3 работы", done: false, value: "2 из 3", checkedAt: "", source: "url", by: "x" },
      { id: "avatar", label: "аватар", done: false, checkedAt: "", source: "url", by: "x" }];
    const proven = stage("t-20261118-14debf72", "verified", 30);
    const answer = ["Условие уже выполнено.", "ИЗМЕРЕНО: works: 3 из 3 на публичной странице · t-20261118-14debf72",
      "ИЗМЕРЕНО: avatar: виден · t-20261118-aaaaaaaa"].join("\n");
    const f = fixture([goal("g", { measures, stages: [proven, stage("t9", "failed", 10)] })], { t9: answer });
    const pass = await f.driver.tick();
    expect(f.measured).toEqual([{ id: "g", input: [expect.objectContaining({ id: "works", label: "3 работы", done: true, value: "3 из 3 на публичной странице",
      source: expect.stringContaining("t-20261118-14debf72") })] }]);
    expect(pass.skipped).toEqual([{ goalId: "g", why: "этап доказал условия цели; они записаны" }]);
    expect(f.submitted).toHaveLength(0);
    // A claim citing no accepted stage of this goal changes nothing.
    const claim = fixture([goal("g", { measures, stages: [stage("t9", "failed", 10)] })], { t9: "ИЗМЕРЕНО: works: 3 из 3 · t-20261118-14debf72" });
    await claim.driver.tick();
    expect(claim.measured).toHaveLength(0);
  });

  it("tells the step to report a condition already proved instead of making a new step", () => {
    expect(stagePrompt(goal("g"), "outside")).toContain("ИЗМЕРЕНО: <id условия>: <что видно> · <ID принятой задачи>");
  });

  it("failures before failuresSince do not lengthen the pause, and an owner's cancel of such a goal starts a new step", async () => {
    // 20.11.2026: five steps failed on the step contract fixed in 799c4f9a; the cancelled sixth waited 24 h.
    const old = [1, 2, 3, 4, 5].map(n => stage(`t${n}`, "failed", 40 - n));
    const cancelled = stage("t6", "cancelled", 0.1);
    const held = fixture([goal("g", { stages: [...old, cancelled] })]);
    expect((await held.driver.tick()).skipped[0].why).toMatch(/\(24 ч\)/);
    const since = fixture([goal("g", { stages: [...old, cancelled] })], {}, { failuresSince: NOW - 20 * 3_600_000 });
    expect((await since.driver.tick()).started?.goalId).toBe("g");
    // A failure after the moment still pauses.
    const fresh = fixture([goal("g", { stages: [...old, stage("t7", "failed", 1)] })], {}, { failuresSince: NOW - 20 * 3_600_000 });
    expect((await fresh.driver.tick()).skipped[0].why).toMatch(/\(2 ч\)/);
  });

  it("failures under replaced rules make a step neither paused nor strong (24.11.2026)", () => {
    const g = goal("g", { title: "14. Мост: клик", stages: [stage("t1", "failed", 30), stage("t2", "failed", 20)] });
    expect(outsideStepQuality(g).quality).toBe("high");
    expect(outsideStepQuality(g, NOW - 10 * 3_600_000)).toMatchObject({ quality: "normal" });
    expect(codeStepQuality(g, undefined, NOW - 10 * 3_600_000).quality).toBe("normal");
  });

  it("a goal the owner held gets no stage until he releases it", async () => {
    // 24.11.2026: three repair goals burned the week's Codex quota with failed steps; the owner: «Да, приостанови».
    const held = fixture([goal("g", { paused: { at: "2026-11-24T10:00:00Z", by: "owner" } })]);
    expect((await held.driver.tick()).skipped).toEqual([{ goalId: "g", why: "цель приостановлена владельцем" }]);
    expect(held.submitted).toHaveLength(0);
    const released = fixture([goal("g")]);
    expect((await released.driver.tick()).started?.goalId).toBe("g");
  });

  it("asks the owner through the goal question when a stage wrote НУЖЕН ВЛАДЕЛЕЦ, and does not start another step", async () => {
    const f = fixture([goal("g", { stages: [stage("t1", "verified")] })], { t1: "Сделано.\nНУЖЕН ВЛАДЕЛЕЦ: external_barrier: FL.ru просит SMS-код на номер владельца." });
    const pass = await f.driver.tick();
    expect(pass.asked).toEqual(["g"]);
    expect(f.asked[0]).toEqual({ id: "g", input: { reason: "external_barrier", text: "FL.ru просит SMS-код на номер владельца." } });
    expect(f.submitted).toHaveLength(0);
  });

  it("does not ask again a question the owner answered after that stage, even after a restart; it starts a stage instead", async () => {
    const answered = goal("g", { stages: [stage("t1", "verified", 10)], ownerAnswers: [{ question: "Пришлите письмо", answer: "Отправил", at: new Date(NOW - 3_600_000).toISOString() }] });
    const f = fixture([answered], { t1: "Письма нет.\nНУЖЕН ВЛАДЕЛЕЦ: external_barrier: Пришлите письмо" });
    const pass = await f.driver.tick();
    expect(f.asked).toHaveLength(0);
    expect(pass.started?.goalId).toBe("g");
    expect(f.submitted[0]!.content).toMatch(/Отправил/);
  });
  it("a stage that answered ЖДЁТ holds the goal for 12 hours", async () => {
    const f = fixture([goal("g", { stages: [stage("t1", "verified")] })], { t1: "ЖДЁТ: тестовое письмо владельца." });
    expect((await f.driver.tick()).skipped[0].why).toBe("этап ответил «ЖДЁТ»");
  });

  it("routes the outside world to Buzha and everything else to a developer", () => {
    expect(goalRoute({ title: "4. Профиль Бужи на FL.ru" })).toBe("outside");
    expect(goalRoute({ title: "7. Бужа отвечает на письмо в Gmail" })).toBe("outside");
    expect(goalRoute({ title: "8. Прогресс цели виден во вкладке «Задачи»", description: "этап показывается во вкладке" })).toBe("code");
    // 12.11: goal 13 went to Buzha because of «Telegram» in its description; it is Workshop code.
    expect(goalRoute({ title: "13. Вопросы владельцу — только через Секретаря", description: "приходит в Telegram от Секретаря; во вкладке «Задачи»" })).toBe("code");
    expect(goalRoute({ title: "11. Задача останавливается, когда пропала среда", description: "пропал браузер Бужи; подтверждено тестом и живым прогоном" })).toBe("code");
    // 06–08.12: D-26 went to Buzha three times for «браузер» in its description; it is Workshop code.
    expect(goalRoute({ title: "D-26: интерактивный SnarkBrowser для всех агентов", description: "общий SnarkBrowser; не создавать второй браузер; не использовать Profile 13" })).toBe("code");
    expect(goalRoute({ title: "Новая интеграция", description: "подключить провайдера; проверить на сайте" })).toBe("code");
    const m = (label: string, done: boolean) => ({ id: label, label, done, checkedAt: "", source: "s", by: "x" });
    expect(goalRoute({ title: "14. Мост: клик", description: "тестом расширения и живым прохождением на FL.ru", measures: [m("Отказ клика с кодом страницы", true), m("Живое прохождение мастера добавления работы на FL.ru до конца", false)] })).toBe("outside");
    expect(goalRoute({ title: "4. Профиль Бужи на FL.ru", measures: [m("аватар", true), m("3 работы", false)] })).toBe("outside");
    expect(stagePrompt(goal("o"), "outside")).toMatch(/бот Секретаря работает/);
    expect(stagePrompt(goal("c"), "code")).toMatch(/отдельном рабочем дереве/);
    expect(stagePrompt(goal("o"), "outside")).toMatch(/делай сама своими инструментами/);
  });

  it("counts failures since the last accepted stage, cancelled ones aside", () => {
    expect(trailingFailures(goal("g", { stages: [stage("a", "failed"), stage("b", "verified"), stage("c", "failed"), stage("d", "cancelled"), stage("e", "failed")] }))).toBe(2);
  });
});

// 16–19.11.2026: ten code steps failed on budget: each was judged against the whole goal with a compile as the only proof.
describe("a code step of a goal", () => {
  it("is judged as one step and proved by the tests of what it changed", () => {
    const spec = codeStageTask({ id: "g-1", title: "Самообучающийся выбор моделей" }, "сделай шаг", "goal-driver:g-1:3:t-2", "Y:/repo");
    expect(spec.acceptance).toHaveLength(1);
    expect(spec.acceptance?.[0]).toContain("ОДИН шаг к цели «Самообучающийся выбор моделей», а не вся цель");
    expect(spec.checks?.map(check => check.type === "command" ? [check.command, ...(check.args ?? [])].join(" ") : check.type))
      .toEqual(["node scripts/stage-prepare.mjs", "pnpm exec tsc --noEmit -p apps/server/tsconfig.json", "node scripts/stage-changed-tests.mjs"]);
    expect(spec).toMatchObject({ goalId: "g-1", isolation: "worktree", idempotencyKey: "goal-driver:g-1:3:t-2", review: { forceStrong: true } });
  });
});

// 19–20.11.2026: every goal step was pinned to the subscriptions with quality high; when both hit the owner's reserves
// the goals stalled while the free cloud executors stood idle. Only a plainly simple step goes to them.
describe("how strong an executor a goal step needs", () => {
  const verified = (answer?: string) => ({ goal: goal("g", { stages: [stage("t1", "verified")] }), answer });

  it("a step the previous accepted step called simple, or a text/analysis goal, is normal", () => {
    const simple = verified("Сделано.\nСЛЕДУЮЩИЙ ШАГ: простой — дописать раздел в docs/agent-acceptor.md и тест на разбор строки");
    expect(codeStepQuality(simple.goal, simple.answer)).toEqual({ quality: "normal", why: "прошлый принятый этап назвал следующий шаг простым" });
    expect(codeStepQuality(goal("d", { title: "Документация очереди агентов" })).quality).toBe("normal");
  });

  it("a hard-to-undo or cross-module step, a step after a refused one and a step of unknown size stay high", () => {
    const hard = verified("СЛЕДУЮЩИЙ ШАГ: сложный — новый слой маршрутизатора");
    expect(codeStepQuality(hard.goal, hard.answer)).toMatchObject({ quality: "high", why: "прошлый этап назвал следующий шаг сложным" });
    const disguised = verified("СЛЕДУЮЩИЙ ШАГ: простой — миграция ключей хранилища задач");
    expect(codeStepQuality(disguised.goal, disguised.answer).quality).toBe("high");
    expect(codeStepQuality(goal("r", { title: "Рефакторинг очереди: документация и код" })).quality).toBe("high");
    const refused = goal("f", { title: "Документация очереди", stages: [stage("t1", "verified"), stage("t2", "failed")] });
    expect(codeStepQuality(refused, "СЛЕДУЮЩИЙ ШАГ: простой — тест")).toMatchObject({ quality: "high", why: "прошлый этап не принят: ступень сильнее (D-17)" });
    // A hint from a stage that was not accepted does not count; unknown size starts with the simplest executor (D-23).
    expect(codeStepQuality(goal("c", { stages: [stage("t1", "cancelled")] }), "СЛЕДУЮЩИЙ ШАГ: простой — тест").quality).toBe("normal");
    expect(codeStepQuality(goal("u", { title: "Самообучающийся выбор моделей" })).quality).toBe("normal");
  });

  it("a normal step is not pinned, so the router gives it to a free cloud executor while the subscriptions are closed", () => {
    const auth = async () => ({ installed: true, subscription: true, checkedAt: new Date().toISOString() }) as never;
    const adapters = [new LocalRouteExecutor({ pickModel: async () => undefined, runText: async () => ({ ok: false }) }), new CodexExecutor({ auth }), new ClaudeCodeExecutor({ auth }),
      new OpenCodeExecutor({ command: () => undefined }), new ApiAgentExecutor("free", { models: async () => [], runText: async () => ({ ok: false }), spend: { reserve: async () => ({ granted: false }), settle: async () => undefined } } as never)];
    const probes = new Map(adapters.map(adapter => [adapter.id, { installed: true, authenticated: true, checkedAt: "now", source: "test" }]));
    const rank = (spec: ReturnType<typeof codeStageTask>) => rankExecutors({ spec, policy: { allowedExecutors: ["local_route", "codex_cli", "claude_code"] }, adapters, probes, preference: "subscription",
      availability: (id: string) => ({ usable: id !== "codex_cli" && id !== "claude_code" }) } as never).filter(candidate => candidate.suitable).map(candidate => candidate.executorId);

    const normal = codeStageTask({ id: "g-1", title: "Документация" }, "шаг", "k", "Y:/repo", "normal");
    expect(normal).toMatchObject({ requirements: { kind: "code_edit", quality: "normal" }, review: { forceStrong: true } });
    expect(normal.allowedExecutors).toBeUndefined();
    expect(normal.acceptance?.[0]).toContain("или лежит в рабочем дереве задачи");
    expect(rank(normal).slice(0, 2).sort()).toEqual(["api_free", "opencode_cli"]);

    const high = codeStageTask({ id: "g-1", title: "Документация" }, "шаг", "k", "Y:/repo");
    expect(high).toMatchObject({ requirements: { kind: "code_edit", quality: "high", qualityFallback: "free_cloud" }, allowedExecutors: ["codex_cli", "claude_code", "opencode_cli", "qoder_cli"] });
    // D-21: with both subscriptions closed OpenCode (shell, tests, commit) takes the strong step; api_free (no shell) does not.
    expect(rank(high)).toEqual(["opencode_cli", "codex_cli", "claude_code"]);
  });

  it("the driver passes the step's quality to submit and asks each code step to size the next one", async () => {
    const f = fixture([goal("g", { title: "Самообучающийся выбор моделей", stages: [stage("t1", "verified")] })], { t1: "СЛЕДУЮЩИЙ ШАГ: простой — тест на разбор ответа" });
    const qualities: string[] = [];
    const driver = new GoalDriver({ ...(f.driver as any).deps, submit: async (_g: GoalView, _r: string, content: string, _k: string, quality: string) => { qualities.push(quality); expect(content).toContain("СЛЕДУЮЩИЙ ШАГ: простой — <что>"); return { taskId: "t-new" }; } });
    expect((await driver.tick()).started).toMatchObject({ route: "code", quality: "normal" });
    expect(qualities).toEqual(["normal"]);
    expect(stagePrompt(goal("o"), "outside")).not.toContain("СЛЕДУЮЩИЙ ШАГ");
  });
});
