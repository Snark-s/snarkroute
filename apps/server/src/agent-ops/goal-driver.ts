import type { Goal, GoalService, GoalView } from "./goals";
import { OWNER_REASONS, TERMINAL_STATES, type AgentIdentity, type AgentTask, type OwnerReason, type TaskSpec } from "./types";

/**
 * The goal driver: Tove (Шорёк) pushes every goal, the one thing that starts work without a chat. On 12.11.2026
 * nine active goals had zero stages: they were assigned to a chat, and a chat acts only while the owner writes
 * to it. On every clock pass the driver takes the most urgent active goal that has no running stage and submits
 * the next step as a stage of that goal, under Tove's identity, to whoever does that kind of work: the outside
 * world (sites, mail, the browser) goes to Buzha, code goes to a developer (Codex / Claude Code) in its own worktree.
 *
 * A failed stage does not stop the goal: the next step carries its reason and has to try another method (D-03),
 * after a growing pause, so one broken tool does not burn the quota. The owner is asked only through the goal
 * question (Secretary, D-03 reasons), when the stage writes «НУЖЕН ВЛАДЕЛЕЦ». A goal that waits for the owner's
 * word or a date and was never started is left alone.
 */
export type GoalDriverDeps = {
  goals: GoalService;
  /** Reads every goal: the owner's view. */
  reader: AgentIdentity;
  /** The identity that asks the owner on a goal (the driving agent). */
  driver: AgentIdentity;
  /** quality matters for a code step: "normal" lets the free cloud executors take it (codeStepQuality). */
  submit: (goal: GoalView, route: GoalRoute, content: string, requestKey: string, quality: StepQuality) => Promise<{ taskId: string }>;
  task: (id: string) => AgentTask | undefined;
  /** answer.md of a finished stage, if any. */
  answer: (task: AgentTask) => Promise<string | undefined>;
  /** Whether the Factory answers its health check. Without it a Factory goal is always left to the Factory. */
  factoryAlive?: () => Promise<boolean>;
  now?: () => number;
  /**
   * Failures before this moment do not lengthen the pause. 20.11.2026: five failed steps in a row held two goals for
   * 24 h, though they had failed on the step contract fixed in 799c4f9a (judged as the whole goal, tsc the only proof),
   * not on the method; the owner asked to stop counting them.
   */
  failuresSince?: number;
};

/**
 * Failures before this moment do not lengthen a goal's pause: first 799c4f9a (the step is judged as a step, live
 * 2026-11-19T21:06:20Z), then D-23 (the simplest executor first, live 2026-11-24T11:34:52Z). 24.11.2026: goal 14 sat
 * on a 16 h pause for four steps that had failed under the old rules; the owner: «Да, сними».
 */
export const STEP_CONTRACT_FIXED_AT = Date.parse("2026-11-24T11:34:52Z");
export type GoalDriverPass = { started?: { goalId: string; taskId: string; route: GoalRoute; quality: StepQuality; why: string }; asked?: string[]; skipped: Array<{ goalId: string; why: string }> };
/** outside: Buzha, the link to the outside world; code: a developer in a worktree of the repository. */
export type GoalRoute = "outside" | "code";
const OUTSIDE = /fl\.ru|gmail|почт|письм|telegram|sms|смс|etsy|adobe stock|illustrators|freelance|браузер|публичн|сайт|аккаунт|портфолио|отклик/i;
/** Factory drives its own income goals (D-08); pushing it needs a way into Factory, not Buzha publishing for it. */
const FACTORY = /фабрик/i;

/** Work on the Workshop itself: its code, tabs, Secretary, Acceptor, tests. */
const CODE = /тест|вкладк|секретар|мастерск|приёмщик|приемщик|репозитор|\bкод\b/i;

/**
 * 12.11.2026: goal 13 («вопросы через Секретаря») went to Buzha because its description mentions Telegram, and
 * Buzha may not delegate into the repository. So: a goal with measures is routed by what is still not done (goal 14:
 * the code is done, the live FL.ru wizard is left); otherwise a title about the outside world wins, then any sign of
 * work on the Workshop itself, then the outside world in the description.
 */
export function goalRoute(goal: Pick<Goal, "title" | "description"> & { measures?: Goal["measures"] }): GoalRoute {
  const open = goal.measures?.filter(measure => !measure.done).map(measure => measure.label).join("\n");
  if (open) return OUTSIDE.test(open) && !CODE.test(open) ? "outside" : CODE.test(open) ? "code" : goalRoute({ title: goal.title, description: goal.description });
  // 09.12.2026, owner: «Отстаньте уж от Бужи. Она чтобы с внешним миром коммуницировать». A word about the outside world
  // in the description no longer sends a goal to her (D-26 «SnarkBrowser» went to Buzha for «браузер» in its
  // description, three times, 06–08.12): only a title or a still-open condition about the outside world does.
  return OUTSIDE.test(goal.title) && !CODE.test(goal.title) ? "outside" : "code";
}

const BASE_PAUSE_MS = 2 * 60 * 60_000, MAX_PAUSE_MS = 24 * 60 * 60_000, WAIT_PAUSE_MS = 12 * 60 * 60_000;
/** A goal written to start on the owner's word or after a date waits until someone attaches its first stage. */
const WAITS_FOR_OWNER = /по слову владельца|^\s*Ждёт:/im;
const OWNER_LINE = /^\s*НУЖЕН ВЛАДЕЛЕЦ:\s*([a-z_]+)\s*:\s*(.+)$/im;
export function ownerQuestionFromAnswer(text: string | undefined): { reason: OwnerReason; question: string } | undefined {
  const match = text ? OWNER_LINE.exec(text) : undefined;
  return match && OWNER_REASONS.includes(match[1] as OwnerReason)
    ? { reason: match[1] as OwnerReason, question: match[2]!.trim() }
    : undefined;
}
const WAIT_LINE = /^\s*ЖДЁТ:\s*(.+)$/im;
/**
 * «ИЗМЕРЕНО: <условие>: <значение> · <ID задачи>». 14–19.11.2026: accepted stages proved goal 4 three times (avatar,
 * title, three works), yet its measure stayed at «2 из 3» from 12.11, and the driver demanded a new step for six days.
 * The line counts only when the task is an accepted stage of the same goal: the Acceptor's proof, not a claim.
 */
const MEASURED_LINE = /^\s*ИЗМЕРЕНО:\s*([\w.-]{1,40})\s*:\s*(.+?)\s*·\s*(t-\d{8}-[0-9a-f]{8})\s*$/gim;

/**
 * How strong an executor a code step needs. 19–20.11.2026: every goal step was pinned to the Codex and Claude
 * subscriptions with quality high, so when both hit the owner's reserves the goals stalled while the free cloud
 * executors (opencode_cli, api_free: quality normal, docs/designs/api-executors.md) stood idle. The executor picks
 * the step, so its size is known only from what the previous accepted step said about the next one
 * («СЛЕДУЮЩИЙ ШАГ: простой|сложный — <что>») and from the goal's own words. The rule is narrow: only a plainly
 * simple step goes "normal" and unpinned; anything hard to undo, a step after a refused one (the ladder's stronger
 * rung, D-17) and every step of unknown size stay "high" with the subscriptions. The strong review judges both.
 */
export type StepQuality = "normal" | "high";
/** Hard to undo or crossing modules (what D-16 calls large): always a strong executor. */
const HARD = /архитектур|подсистем|рефактор|миграц|протокол|формат маршрут|\.orp|\.snarknode|хранилищ|удал[еяи]|необратим|безопасн|секрет|парол|деньг|оплат|платн|нескольк\S* модул|across modules|migration|refactor|protocol|security/i;
/** Plainly text or analysis work, by the goal's title. */
const SIMPLE_GOAL = /документ|описани|отч[её]т|анализ|исследова|справк|инструкц|паспорт|readme|перевод/i;
const NEXT_STEP_LINE = /^\s*СЛЕДУЮЩИЙ ШАГ:\s*(простой|сложный)(?![а-яё])[\s:—–-]*(.*)$/im;

/** Failed stages after `since` in a row (24.11.2026: a step is not made strong by failures under rules since replaced). */
function failuresSince(goal: GoalView, since = Number.NEGATIVE_INFINITY): number {
  return trailingFailures({ ...goal, stages: goal.stages.filter(stage => stage.state !== "failed" || Date.parse(stage.updatedAt) >= since) });
}

export function codeStepQuality(goal: GoalView, lastAnswer?: string, since?: number): { quality: StepQuality; why: string } {
  const open = goal.measures?.filter(measure => !measure.done).map(measure => measure.label).join("\n") ?? "";
  if (HARD.test(`${goal.title}\n${open}`)) return { quality: "high", why: "цель труднообратима или меняет несколько модулей" };
  if (failuresSince(goal, since)) return { quality: "high", why: "прошлый этап не принят: ступень сильнее (D-17)" };
  const next = goal.stages.at(-1)?.state === "verified" && lastAnswer ? NEXT_STEP_LINE.exec(lastAnswer) : null;
  if (next?.[1] === "сложный") return { quality: "high", why: "прошлый этап назвал следующий шаг сложным" };
  if (next?.[1] === "простой") return HARD.test(next[2] ?? "") ? { quality: "high", why: "следующий шаг назван простым, но он труднообратим" }
    : { quality: "normal", why: "прошлый принятый этап назвал следующий шаг простым" };
  if (SIMPLE_GOAL.test(goal.title)) return { quality: "normal", why: "цель — текст или анализ" };
  // D-23: size unknown is not a reason for a strong executor; a refused weak attempt escalates by itself.
  return { quality: "normal", why: "размер шага неизвестен: сначала простой исполнитель (D-23)" };
}

/** D-23: a step in the outside world (Buzha) is strong only when it is hard to undo or the previous one was refused. */
export function outsideStepQuality(goal: GoalView, since?: number): { quality: StepQuality; why: string } {
  const open = goal.measures?.filter(measure => !measure.done).map(measure => measure.label).join("\n") ?? "";
  if (HARD.test(`${goal.title}\n${open}`)) return { quality: "high", why: "цель труднообратима или касается денег и безопасности" };
  if (failuresSince(goal, since)) return { quality: "high", why: "прошлый этап не принят: ступень сильнее (D-17)" };
  return { quality: "normal", why: "сначала простой исполнитель Бужи (D-23)" };
}

export function stageSummary(stage: GoalView["stages"][number]): string {
  return `- ${stage.id} · ${stage.state} · ${stage.title.slice(0, 120)}${stage.state === "verified" ? "" : `\n  причина: ${stage.reason.replace(/\s+/g, " ").slice(0, 600)}`}`;
}

/**
 * 14.11.2026: the Factory had been stopped since 11.11 and its income goal (15) had no stage: the driver left every
 * Factory goal to the Factory (D-08), and a stopped Factory drives nothing. From 14.11 a stopped Factory's goal went
 * to Buzha; on 09.12.2026 the owner took that away from her (she is for outside communication). The Sentinel raises
 * a crashed Factory by itself, and a Factory the owner stopped waits for his «Запустить» (F-07).
 */
export const FACTORY_DOWN_HOLD = "Фабрика не отвечает: её поднимает Смотритель, остановленную запускает владелец (F-07)";

export function stagePrompt(goal: GoalView, route: GoalRoute = goalRoute(goal), notes: string[] = []): string {
  const stages = goal.stages.slice(-8);
  const failedInRow = trailingFailures(goal);
  const how = route === "outside"
    ? ["2. Работу в браузере, почте и на сайтах делай сама своими инструментами. Если нужен код, передай его через delegate исполнителю-разработчику с тестами и точной папкой репозитория."]
    : ["2. Ты работаешь в отдельном рабочем дереве репозитория SnarkRoute. Измени код, добавь или обнови тесты, прогони сфокусированные проверки (vitest затронутых файлов, tsc) и закоммить результат в ветку задачи. Не сливай в main и не перезапускай службы.",
       "   Если у тебя нет оболочки, оставь изменения в этом рабочем дереве: проверки прогонит Приёмщик.",
       "   Если шаг требует внешнего мира (сайт, почта, браузер), не делай его сам: опиши в answer.md, что именно поручить Буже."];
  return [
    `Шорёк передаёт тебе следующий шаг цели владельца ${goal.id} «${goal.title}». Сделай ОДИН конкретный шаг к цели и докажи его.`,
    "",
    "Цель и критерий:",
    goal.description ?? goal.title,
    "",
    stages.length ? `Этапы до сих пор (последние ${stages.length}):\n${stages.map(stageSummary).join("\n")}` : "Этапов ещё не было.",
    goal.measures?.length ? `\nИзмерено:\n${goal.measures.map(m => `- ${m.done ? "да" : "нет"} · ${m.label}${m.value ? ` (${m.value})` : ""} · ${m.source}`).join("\n")}` : "",
    goal.ownerAnswers?.length ? `\nОтветы владельца:\n${goal.ownerAnswers.slice(0, 3).map(a => `- на «${a.question.slice(0, 200)}»: ${a.answer.slice(0, 600)}`).join("\n")}` : "",
    ...notes.map(note => `\n${note}`),
    failedInRow ? `\nПодряд не принято этапов: ${failedInRow}. Не повторяй их способ: прочитай причины выше и выбери другой путь, инструмент или исполнителя (D-03).` : "",
    "",
    "Как работать:",
    "1. Сначала прочитай фактическое состояние (публичную страницу, файл, тест, задачу по ID), чтобы не повторить уже сделанное.",
    ...how,
    "3. Один шаг — это одно проверяемое изменение мира или одно поручение разработчику, доведённое до ID задачи.",
    "4. Если шаг упирается во владельца (деньги, его решение, внешний барьер вроде CAPTCHA или 2FA, недобываемые сведения), напиши в answer.md отдельной строкой: «НУЖЕН ВЛАДЕЛЕЦ: <owner_decision|needs_money|external_barrier|unobtainable_info>: <вопрос с вариантами>». Вопрос уйдёт через Секретаря.",
    "5. Если цель ждёт даты, лимита или слова владельца, ничего не делай и напиши строку «ЖДЁТ: <что и до когда>».",
    "6. В answer.md: что сделано, чем подтверждено (URL, тест, ID задачи), что осталось, какой следующий шаг.",
    "7. Если условие цели уже выполнено и это доказывает принятый Приёмщиком этап этой цели, не делай лишнего шага, а напиши для каждого такого условия строку «ИЗМЕРЕНО: <id условия>: <что видно> · <ID принятой задачи>». Отметки «Измерено» выше могут быть устаревшими.",
    ...(route === "code" ? ["8. Последней строкой answer.md оцени следующий шаг: «СЛЕДУЮЩИЙ ШАГ: простой — <что>», если это текст, анализ или правка одного-двух файлов с тестом без миграций, удаления данных, протокола и денег; иначе «СЛЕДУЮЩИЙ ШАГ: сложный — <что>». Простой шаг может достаться более слабому бесплатному исполнителю."] : []),
    "",
    "Ограничения: не вводи пароли и коды; не принимай юридические согласия; ничего не оплачивай; не создавай аккаунты; не публикуй личные данные владельца; свой Telegram Бужи на паузе по решению владельца (бот Секретаря работает, вопросы владельцу идут через него); действие с неизвестным исходом не повторяй, а сначала проверь его результат."
  ].filter(line => line !== "").join("\n").replace(/\n(?=Как работать:|Ограничения:)/g, "\n\n");
}

/**
 * The task for one code step of a goal. 16–19.11.2026: ten steps of two goals failed on budget although the developer
 * finished seven times in a row. Each was judged against the whole goal (acceptance = the goal's description) with a
 * compile as the only machine check, so strong reviewers refused every single step. A step is now judged as a step,
 * and its proof is the tests related to what it changed (scripts/stage-changed-tests.mjs, merge base with main).
 */
export function codeStageTask(goal: Pick<Goal, "id" | "title">, content: string, requestKey: string, workspace: string, quality: StepQuality = "high"): TaskSpec {
  // A normal step is not pinned: the router (subscription → free → local → paid, D-17 for paid) gives it to a free
  // cloud executor while the subscriptions are closed. A shell-less one (api_free) cannot commit, so its change may
  // stay in the task's worktree; the checks below read the worktree against main either way.
  const kept = quality === "high" ? "изменение закоммичено в ветку задачи" : "изменение закоммичено в ветку задачи или лежит в рабочем дереве задачи";
  return {
    title: `Шаг цели: ${goal.title}`.slice(0, 100), goal: content, goalId: goal.id, workspace, isolation: "worktree",
    // D-21: a strong step waits for the subscriptions only while OpenCode's free model cannot take it either; it has a
    // shell, so it runs the tests and commits. The shell-less api_free stays out of strong steps.
    requirements: { kind: "code_edit", quality, ...(quality === "high" ? { qualityFallback: "free_cloud" as const } : {}) },
    ...(quality === "high" ? { allowedExecutors: ["codex_cli", "claude_code", "opencode_cli", "qoder_cli"] } : {}),
    acceptance: [
      `Сделан и доказан ОДИН шаг к цели «${goal.title}», а не вся цель: ${kept}, тесты, связанные с изменёнными файлами, проходят, в answer.md сказано, что сделано, чем подтверждено (файлы, тесты, ID задач), что осталось и какой следующий шаг. Шаг, который честно упёрся во владельца или в срок, принимается со строкой «НУЖЕН ВЛАДЕЛЕЦ: …» или «ЖДЁТ: …» и причиной в answer.md.`
    ],
    checks: [
      // The worktree gets its dependencies here, not from the executor (20.11.2026: «tsc not found» after OpenCode).
      { type: "command", command: "node", args: ["scripts/stage-prepare.mjs"], timeoutMs: 900_000 },
      { type: "command", command: "pnpm", args: ["exec", "tsc", "--noEmit", "-p", "apps/server/tsconfig.json"], timeoutMs: 600_000 },
      { type: "command", command: "node", args: ["scripts/stage-changed-tests.mjs"], timeoutMs: 900_000 }
    ],
    permissions: { fileWrite: true, shell: "tests", network: false }, review: { forceStrong: true },
    constraints: ["Меняй код в этом отдельном рабочем дереве и закоммить результат в ветку задачи. Не сливай в main, не перезапускай службы, не отправляй сообщения и не меняй аккаунты."],
    budget: { wallMinutes: 60, subscriptionRuns: 4, maxTurns: 60 }, idempotencyKey: requestKey
  };
}

/** Stages not accepted since the last accepted one (cancelled ones do not count). */
export function trailingFailures(goal: GoalView): number {
  let count = 0;
  for (const stage of [...goal.stages].reverse()) {
    if (stage.state === "verified") break;
    if (stage.state === "failed") count += 1;
  }
  return count;
}

export class GoalDriver {
  /** Goals whose last finished stage reported «ЖДЁТ» (until when). Lost on restart: then it is simply asked again. */
  private waiting = new Map<string, number>();
  private handled = new Set<string>();
  constructor(private readonly deps: GoalDriverDeps) {}
  private now() { return this.deps.now?.() ?? Date.now(); }

  /** Why this goal is not driven now, or undefined if it is. */
  private hold(goal: GoalView, factoryDown: boolean): string | undefined {
    if (goal.ownerQuestion) return "вопрос у Секретаря";
    if (goal.paused) return "цель приостановлена владельцем";
    // 09.12.2026, owner: Buzha is not the Factory's stand-in. A Factory goal waits for the Factory; the Sentinel
    // raises a crashed one, a stopped one is started by the owner (F-07).
    if (FACTORY.test(goal.title)) return factoryDown ? FACTORY_DOWN_HOLD : "цель ведёт сама Фабрика (D-08)";
    if (goal.measures?.length && goal.measures.every(measure => measure.done)) return "все условия выполнены";
    if (goal.stages.some(stage => !TERMINAL_STATES.has(stage.state))) return "этап уже идёт";
    if (!goal.stages.length && !goal.measures?.length && WAITS_FOR_OWNER.test(goal.description ?? "")) return "ждёт слова владельца или срока";
    const until = this.waiting.get(goal.id);
    if (until && until > this.now()) return "этап ответил «ЖДЁТ»";
    const last = goal.stages.at(-1);
    if (last && last.state !== "verified") {
      const since = this.deps.failuresSince ?? Number.NEGATIVE_INFINITY;
      const counted = trailingFailures({ ...goal, stages: goal.stages.filter(stage => stage.state !== "failed" || Date.parse(stage.updatedAt) >= since) });
      // A step the owner cancelled to have it set again is not a failure: with nothing counted, no pause.
      if (counted || last.state !== "cancelled") {
        const failures = Math.max(1, counted);
        const pause = Math.min(MAX_PAUSE_MS, BASE_PAUSE_MS * 2 ** (failures - 1));
        if (Date.parse(last.updatedAt) + pause > this.now()) return `пауза после неудачи (${Math.round(pause / 3_600_000)} ч)`;
      }
    }
    return undefined;
  }

  /** Records the conditions the stage reported as proven by an accepted stage of the same goal. */
  private async recordMeasured(goal: GoalView, text: string): Promise<boolean> {
    const known = new Map((goal.measures ?? []).map(measure => [measure.id, measure]));
    const proven = new Map(goal.stages.filter(stage => stage.state === "verified").map(stage => [stage.id, stage]));
    const items = [...text.matchAll(MEASURED_LINE)]
      .filter(([, id, , taskId]) => known.has(id) && !known.get(id)!.done && proven.has(taskId))
      .map(([, id, value, taskId]) => ({ id, label: known.get(id)!.label, done: true, value: value.slice(0, 200),
        source: `этап ${taskId} цели принят Приёмщиком (${proven.get(taskId)!.title.slice(0, 120)})` }));
    if (!items.length) return false;
    await this.deps.goals.measure(goal.id, this.deps.driver, items);
    return true;
  }

  /** answer.md of the last stage when it was accepted: it names the size of the next step. */
  private async lastAnswer(goal: GoalView): Promise<string | undefined> {
    const last = goal.stages.at(-1);
    const stageTask = last?.state === "verified" ? this.deps.task(last.id) : undefined;
    return stageTask ? await this.deps.answer(stageTask).catch(() => undefined) : undefined;
  }

  /** Reads what the last finished stage asked for: an owner question or a wait. */
  private async readOutcome(goal: GoalView): Promise<"asked" | "measured" | undefined> {
    const last = goal.stages.at(-1);
    if (!last || !TERMINAL_STATES.has(last.state) || this.handled.has(last.id)) return undefined;
    this.handled.add(last.id);
    const stageTask = this.deps.task(last.id);
    const stageText = stageTask ? await this.deps.answer(stageTask).catch(() => undefined) : undefined;
    if (stageText && await this.recordMeasured(goal, stageText).catch(() => false)) return "measured";
    // `handled` is lost on every restart. 13.11.2026 the owner answered «Отправил» twice and was asked the same question
    // again two minutes later each time: the old stage's answer.md was read anew. An answer given after the stage
    // finished closes its question for good; the next pass starts a stage that acts on that answer.
    if (goal.ownerAnswers?.some(answer => Date.parse(answer.at) >= Date.parse(last.updatedAt))) return undefined;
    const text = stageText;
    if (!text) return undefined;
    const owner = ownerQuestionFromAnswer(text);
    if (owner) {
      await this.deps.goals.ask(goal.id, this.deps.driver, { reason: owner.reason, text: owner.question });
      return "asked";
    }
    if (WAIT_LINE.test(text)) this.waiting.set(goal.id, this.now() + WAIT_PAUSE_MS);
    return undefined;
  }

  /** One clock pass: at most one new stage, so the quota is spent on the most urgent goal first. */
  async tick(): Promise<GoalDriverPass> {
    const pass: GoalDriverPass = { skipped: [] };
    const factoryDown = this.deps.factoryAlive ? !(await this.deps.factoryAlive().catch(() => false)) : false;
    const goals = this.deps.goals.list(this.deps.reader, { states: ["active"], limit: 500 })
      .sort((a, b) => b.priority - a.priority || (a.deadline ?? "9999").localeCompare(b.deadline ?? "9999") || a.createdAt.localeCompare(b.createdAt));
    for (const goal of goals) {
      const outcome = await this.readOutcome(goal).catch(() => undefined);
      if (outcome === "asked") { (pass.asked ??= []).push(goal.id); continue; }
      if (outcome === "measured") { pass.skipped.push({ goalId: goal.id, why: "этап доказал условия цели; они записаны" }); continue; }
      const why = this.hold(goal, factoryDown);
      if (why) { pass.skipped.push({ goalId: goal.id, why }); continue; }
      if (pass.started) { pass.skipped.push({ goalId: goal.id, why: "в этом такте уже начат другой шаг" }); continue; }
      const requestKey = `goal-driver:${goal.id}:${goal.stages.length + 1}:${goal.stages.at(-1)?.id ?? "start"}`;
      const route: GoalRoute = goalRoute(goal);
      const { quality, why: qualityWhy } = route === "code" ? codeStepQuality(goal, await this.lastAnswer(goal), this.deps.failuresSince) : outsideStepQuality(goal, this.deps.failuresSince);
      const { taskId } = await this.deps.submit(goal, route, stagePrompt(goal, route), requestKey, quality);
      pass.started = { goalId: goal.id, taskId, route, quality, why: qualityWhy };
    }
    return pass;
  }
}

export type { Goal };
