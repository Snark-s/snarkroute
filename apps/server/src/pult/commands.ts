import { sha256 } from "./crypto";

/**
 * D-37: what the phone may ask for, and nothing else. Every command goes through the same owner routes as the Workshop
 * page, so their guards stay in force: an external action in flight refuses a restart, a paid API stays closed to an
 * order, one source keeps the money limit. There is no path, shell or arbitrary URL here.
 */
export type Reply = { status: number; body: any };
export type Local = (target: "server" | "launcher" | "bridge", method: "GET" | "POST" | "PUT", path: string, body?: unknown, timeoutMs?: number) => Promise<Reply>;
export type Deps = { local: Local; sleep: (ms: number) => Promise<void>; now: () => number };
export type Outcome = { ok: boolean; text: string; data?: unknown };

const OPS = "/api/agent-ops";
class Refused extends Error {}
const words = (value: unknown, max: number, name: string) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Refused(`${name}: нужен текст до ${max} символов.`);
  return value.trim();
};
const taskId = (value: unknown) => { if (typeof value !== "string" || !/^[\w-]{3,80}$/.test(value)) throw new Refused("Нет номера задачи."); return value; };
const percent = (value: unknown) => { if (typeof value !== "number" || !(value >= 0 && value <= 100)) throw new Refused("Лимит подписки: от 0 до 100%."); return value; };
const amountOf = (value: unknown) => { if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1_000_000) throw new Refused("Сумма: от 0 до 1 000 000."); return value; };

async function must(deps: Deps, ...args: Parameters<Local>): Promise<any> {
  const reply = await deps.local(...args);
  if (reply.status >= 400) throw new Refused(String(reply.body?.error ?? `Мастерская ответила ошибкой ${reply.status}.`).slice(0, 600));
  return reply.body;
}

/** The wording both parsers of «Решения» №41 (Workshop and Tove) understand. */
export function moneyText(amount: number, days: number): string {
  if (!Number.isInteger(days) || days < 1 || days > 31) throw new Refused("Период: от 1 до 31 дня.");
  const period = days === 1 ? "в день" : days === 7 ? "в неделю" : days >= 30 ? "в месяц" : `на ${days} ${days % 10 === 1 && days !== 11 ? "день" : [2, 3, 4].includes(days % 10) && ![12, 13, 14].includes(days) ? "дня" : "дней"}`;
  return `${amount} руб ${period}`;
}

async function restart(deps: Deps, service: unknown): Promise<string> {
  const reason = "Владелец перезапустил с пульта через интернет.";
  if (service === "snarkbridge") {
    await must(deps, "server", "POST", `${OPS}/restart`, { service, reason }, 150_000);
    return "SnarkBridge перезапущен.";
  }
  if (service !== "snarkroute") throw new Refused("Такую службу пульт не перезапускает.");
  const before = await deps.local("launcher", "GET", "/status", undefined, 5000).then(r => r.body?.operation?.id, () => undefined);
  let asked = false;
  try { await must(deps, "server", "POST", `${OPS}/restart`, { service, reason }, 20_000); asked = true; }
  catch (error) { if (error instanceof Refused) throw error; }
  // A dead or hung server cannot restart itself: the launcher that owns it can.
  if (!asked) {
    const status = await deps.local("launcher", "GET", "/status", undefined, 5000).catch(() => undefined);
    if (!status) throw new Refused("Лаунчер Мастерской не отвечает: поднять SnarkRoute можно только за компьютером.");
    if (!status.body?.operation || status.body.operation.id === before) await must(deps, "launcher", "POST", "/restart", {}, 20_000);
  }
  const deadline = deps.now() + 5 * 60_000;
  while (deps.now() < deadline) {
    await deps.sleep(2000);
    const operation = await deps.local("launcher", "GET", "/status", undefined, 5000).then(r => r.body?.operation, () => undefined);
    if (!operation || operation.id === before) continue;
    if (operation.state === "healthy") return "SnarkRoute перезапущен и отвечает.";
    if (operation.state === "error") throw new Refused(`SnarkRoute не поднялся: ${String(operation.error ?? "причина в журнале сервера").slice(0, 400)}`);
  }
  throw new Refused("За 5 минут SnarkRoute не подтвердил запуск. Сторож лаунчера продолжит попытки.");
}

const ASKS_EVERY_TIME = ["freehand_cli"];
/** Same rule as «Подготовить и отправить»: the advice first, then the owner's own last choice if it can wait in the queue. */
async function sendTask(deps: Deps, id: string, requestKey: string): Promise<string> {
  const path = `${OPS}/tasks/${encodeURIComponent(id)}`;
  const [{ recommendation }, { executors }] = await Promise.all([must(deps, "server", "GET", `${path}/dispatch/recommendation`, undefined, 60_000), must(deps, "server", "GET", `${OPS}/advanced-executors`, undefined, 60_000)]);
  const advice = recommendation?.recommended;
  let choice = advice?.available && advice.model && !ASKS_EVERY_TIME.includes(advice.executor) ? { executor: advice.executor, model: advice.model, effort: advice.effort } : undefined;
  if (!choice) {
    const status = await must(deps, "server", "GET", `${OPS}/status`, undefined, 30_000);
    for (const task of status.tasks ?? []) {
      const last = task.handoff?.last, executor = last && (executors ?? []).find((view: any) => view.id === last.executor), model = executor?.models?.find((item: any) => item.id === last.model);
      if (!executor?.enabled || !model?.available || ASKS_EVERY_TIME.includes(executor.id)) continue;
      if (executor.blocker && !["busy", "quota", "limit"].includes(executor.blocker.kind)) continue;
      choice = { executor: executor.id, model: model.id, effort: model.efforts?.includes(last.effort) ? last.effort : undefined };
      break;
    }
  }
  if (!choice) throw new Refused("Сейчас нет подходящего исполнителя. Поручение сохранено и ждёт отправки.");
  await must(deps, "server", "POST", `${path}/dispatch`, { ...choice, mode: "queue", requestKey, timeoutMinutes: 90 }, 60_000);
  const executor = (executors ?? []).find((view: any) => view.id === choice!.executor);
  return `В очереди: ${[executor?.label ?? choice.executor, executor?.models?.find((item: any) => item.id === choice!.model)?.label ?? choice.model].join(" · ")}.`;
}

/**
 * What the owner may do with a task, in the words of the Workshop's own buttons. The server chose the main step
 * (task-view.ts); the rest follows the state, so a finished or failed task is never a dead end on the phone.
 */
export function taskActions(task: any): string[] {
  const kind = task.view?.action?.kind, state = task.state, manual = task.spec?.dispatch === "manual", bound = Boolean(task.clientBound);
  const terminal = ["failed", "cancelled", "verified"].includes(state), working = ["running", "queued", "checking", "fixing"].includes(task.view?.status);
  const main = kind === "dispatch" ? bound ? [] : ["send"] : kind === "allow_network" ? ["network"] : ["recheck", "accept", "integrate", "restart", "resume", "answer"].includes(kind) ? [kind] : [];
  return [...new Set([...main,
    ...(state === "failed" && !manual && !bound ? ["retry"] : []),
    ...(state === "unknown_outcome" ? ["accept", "fail"] : []),
    ...(working && !terminal ? ["pause"] : []),
    ...(working && !terminal && task.resourceOrigin !== "owner" ? ["first"] : []), ...(state === "paused" && task.pauseRequestedAt ? ["resume"] : []),
    ...(state === "verified" && !bound && task.reviews?.at(-1)?.decision === "accept" ? ["rework"] : []),
    ...(terminal ? ["archive"] : state === "paused" ? ["obsolete"] : ["cancel"])])];
}

async function actOnTask(deps: Deps, args: any, id: string): Promise<string> {
  const task = taskId(args.taskId), path = `${OPS}/tasks/${task}`, note = args.note ? words(args.note, 4000, "Замечание") : undefined;
  const post = (tail: string, body: unknown = {}) => must(deps, "server", "POST", path + tail, body, 60_000);
  switch (args.action) {
    case "send": if (note) await post("/clarify", { text: note }); return sendTask(deps, task, `owner:pult:${id}`);
    case "recheck": await post("/recheck", { allowNetwork: false }); return "Проверяю сохранённый результат. Исполнитель не запускается.";
    case "network": await post("/recheck", { allowNetwork: true }); return "Скачиваю недостающие пакеты и проверяю результат.";
    case "accept": await post("/resolve", { action: "mark_verified", note: note ?? "Владелец принял с пульта" }); return "Принято.";
    case "fail": await post("/resolve", { action: "mark_failed", ...(note ? { note } : {}) }); return "Отмечено неудачей.";
    case "integrate": await post("/integrate"); return "Проверяю вместе с основной веткой и переношу.";
    case "resume": await post("/resume"); return "Задача продолжается.";
    case "pause": await post("/pause"); return "Пауза поставлена.";
    case "first": await post("/owner-priority"); return "Теперь это твоё прямое поручение, фоновые ограничения его не держат.";
    case "cancel": await post("/cancel"); return "Задача отменена.";
    case "obsolete": await post("/close-obsolete"); return "Закрыто как ненужное и убрано в архив.";
    case "archive": await must(deps, "server", "PUT", `${path}/archive`, { archived: true }, 30_000); return "Убрано в архив. Вернуть можно из Мастерской.";
    case "rework": {
      if (!note) throw new Refused("Напиши, что доделать.");
      const current = await must(deps, "server", "GET", path, undefined, 30_000), reviewId = current.task.reviews?.at(-1)?.id;
      if (!reviewId) throw new Refused("У задачи нет проверки, которую можно вернуть.");
      await post("/owner-review", { reviewId, decision: "rework", note });
      return `Замечания записаны. ${await sendTask(deps, task, `owner:pult:${id}`).catch(error => error instanceof Refused ? error.message : "Отправка не подтверждена, проверь задачу.")}`;
    }
    case "retry": {
      const { task: current, taskBudget } = await must(deps, "server", "GET", path, undefined, 30_000);
      if (current.state !== "failed") throw new Refused("Задача уже изменилась. Обнови список.");
      const reason = note ?? "Владелец попросил попробовать ещё раз";
      // One explicit extra run on top of the spent ones; the history and the repeat guard stay.
      if (taskBudget.attemptsUsed >= taskBudget.attemptsLimit) await post("/budget", { budget: { maxAttempts: (current.spec.retry?.maxAttempts ?? 4) + 1 }, reason });
      await post("/resolve", { action: "continue", note: reason });
      return "Возвращена в очередь ещё на одну попытку.";
    }
  }
  throw new Refused("Такого действия с задачей нет.");
}

async function openTask(deps: Deps, value: unknown) {
  const path = `${OPS}/tasks/${taskId(value)}`, { task, taskBudget } = await must(deps, "server", "GET", path, undefined, 30_000);
  const text = task.state === "verified" ? await must(deps, "server", "GET", `${path}/text-result`, undefined, 30_000).then(body => body.text, () => null) : null;
  const criteria = (task.reviews?.at(-1)?.criteria ?? []).slice(0, 20).map((item: any) => ({ ok: item.status === "confirmed", text: cut(task.contract?.criteria?.find((c: any) => c.id === item.criterionId)?.description ?? item.criterionId, 300), reason: cut(item.reason, 400) }));
  return { text: "Открыто.", data: { goal: cut(task.spec.goal, 5000), reason: cut(task.reason, 2500), next: cut(task.nextStep, 1500), result: cut(text || task.result?.summary, 12_000), files: (task.result?.changedFiles ?? []).slice(0, 30).map((file: unknown) => cut(file, 200)),
    criteria, attempts: `${taskBudget?.attemptsUsed ?? task.attempts?.length ?? 0} из ${taskBudget?.attemptsLimit ?? "?"}`, model: cut(task.attempts?.at(-1)?.model, 80), created: task.createdAt, from: cut(task.agentId, 80) } };
}

/** The board of the Workshop: everything unfinished first, whatever its age. */
const board = (deps: Deps) => must(deps, "server", "GET", `${OPS}/tasks?view=board&archive=unarchived&limit=500`, undefined, 30_000);
const WEEK_MS = 7 * 24 * 3600_000;
const oldFailures = (tasks: any[], now: number) => tasks.filter(task => task.state === "failed" && now - Date.parse(task.updatedAt) > WEEK_MS);

export const COMMANDS: Record<string, (args: any, deps: Deps, id: string) => Promise<string | { text: string; data: unknown }>> = {
  "task.open": (args, deps) => openTask(deps, args.taskId),
  "task.act": (args, deps, id) => actOnTask(deps, args, id),
  /** Archiving is reversible in the Workshop; journals and files stay where they are. */
  async "tasks.sweep"(_args, deps) {
    let moved = 0, refused = 0;
    for (const task of oldFailures((await board(deps)).tasks, deps.now()))
      await must(deps, "server", "PUT", `${OPS}/tasks/${taskId(task.id)}/archive`, { archived: true }, 30_000).then(() => { moved++; }, () => { refused++; });
    return `В архив убрано: ${moved}.${refused ? ` Не вышло: ${refused}.` : ""} Вернуть можно из Мастерской.`;
  },
  restart: (args, deps) => restart(deps, args.service),
  async "task.create"(args, deps, id) {
    const prompt = words(args.text, 20_000, "Поручение");
    const kind = ["analysis", "text", "code_edit", "code_review"].includes(args.kind) ? args.kind : "analysis";
    const made = await must(deps, "server", "POST", `${OPS}/handoff/prepare`, { title: prompt.split("\n")[0].slice(0, 100), summary: prompt.slice(0, 4000), prompt, kind,
      source: "Пульт через интернет", idempotencyKey: `pult:${id}`, ...(args.when === "computer_free" ? { runWhen: "computer_free" } : {}) }, 60_000);
    if (args.send !== true) return "Поручение подготовлено и ждёт отправки.";
    try { return await sendTask(deps, made.taskId, `owner:pult:${id}`); }
    catch (error) { return `Поручение сохранено, но не отправлено. ${error instanceof Refused ? error.message : "Мастерская не ответила."}`; }
  },
  async "limits.policy"(args, deps) {
    if (args.subscription !== "codex" && args.subscription !== "claude" || typeof args.enabled !== "boolean") throw new Refused("Не понял, какую подписку менять.");
    const { policy } = await must(deps, "server", "PUT", `${OPS}/automation-policy`, { subscriptions: { [args.subscription]: { enabled: args.enabled, fiveHourPercent: percent(args.five), weeklyPercent: percent(args.week) } } }, 30_000);
    const saved = policy.subscriptions[args.subscription];
    return `Сохранено: ${saved.enabled ? "агенты тратят сами" : "агентам закрыто"}, 5 часов до ${saved.fiveHourPercent}%, неделя до ${saved.weeklyPercent}%.`;
  },
  async "limits.money"(args, deps) {
    const answer = moneyText(amountOf(args.amount), args.days);
    await must(deps, "server", "PUT", "/api/workshop/pult/money-limit", { answer, expected: String(args.was ?? "") }, 45_000);
    return `Общий лимит: ${answer}.`;
  },
  async "limits.provider"(args, deps) {
    if (typeof args.provider !== "string" || !/^[a-z0-9_.-]{1,64}$/i.test(args.provider)) throw new Refused("Не понял, какой это провайдер.");
    const { week } = await must(deps, "server", "PUT", `${OPS}/provider-money/${encodeURIComponent(args.provider)}/limit`, { amount: amountOf(args.amount), currency: args.currency === "RUB" ? "RUB" : "USD" }, 30_000);
    return `Недельный лимит: ${week.limit.amount} ${week.limit.currency === "USD" ? "$" : "₽"}.`;
  },
  async "secretary.message"(args, deps, id) {
    await must(deps, "server", "POST", `${OPS}/secretary/messages`, { text: words(args.text, 20_000, "Сообщение"), source: "workshop", requestKey: `pult:${id}` }, 60_000);
    return "Секретарь приняла и раскладывает на этапы.";
  },
  async "secretary.answer"(args, deps) {
    const key = words(args.key, 300, "Вопрос");
    if (args.taskId) {
      if (!["answer", "extend", "stop"].includes(args.action)) throw new Refused("Неизвестное действие с вопросом.");
      await must(deps, "server", "POST", `${OPS}/owner-questions/${taskId(args.taskId)}`, { action: args.action, discussionKey: key, ...(args.answer ? { note: words(args.answer, 4000, "Ответ") } : {}) }, 60_000);
      return args.action === "stop" ? "Задача остановлена." : args.action === "extend" ? "Продлено, задача продолжается." : "Ответ передан, задача продолжается.";
    }
    const path = `${OPS}/secretary/discussions/${encodeURIComponent(key)}`, answer = words(args.answer, 4000, "Ответ");
    let expectedQuestion: string;
    if (key.startsWith("sheet:")) {
      // The answer belongs to the question the owner saw, not to whatever stands in that row now.
      const { questions } = await must(deps, "server", "GET", "/api/system/secretary/questions", undefined, 45_000);
      expectedQuestion = (questions as any[]).find(item => `sheet:${item.id}` === key)?.question ?? "";
      if (!expectedQuestion || args.digest !== sha256(expectedQuestion).slice(0, 16)) throw new Refused("Вопрос успел измениться. Обнови список и ответь ещё раз.");
    } else expectedQuestion = (await must(deps, "server", "GET", path, undefined, 45_000)).discussion.question.question; // a goal key already names its exact question
    await must(deps, "server", "POST", `${path}/decision`, { answer, expectedQuestion }, 60_000);
    return "Ответ записан.";
  }
};

export async function execute(command: string, args: unknown, id: string, deps: Deps): Promise<Outcome> {
  const run = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!run) return { ok: false, text: "Такой команды у пульта нет." };
  try {
    const done = await run(args && typeof args === "object" ? args : {}, deps, id);
    return typeof done === "string" ? { ok: !done.startsWith("Поручение сохранено, но"), text: done } : { ok: true, ...done };
  } catch (error) {
    return { ok: false, text: error instanceof Refused ? error.message : "SnarkRoute не ответил. Проверь состояние перед повтором." };
  }
}

const cut = (value: unknown, max: number) => { const text = String(value ?? "").trim(); return text.length > max ? `${text.slice(0, max - 1)}…` : text; };

const groupOf = (task: any): "owner" | "work" | "failed" | "done" => {
  const status = task.view?.status;
  return status === "failed" ? "failed" : status === "done" ? "done" : status === "decision" || status === "paused" || task.view?.needsOwner ? "owner" : "work";
};

/** One picture for the phone. A part that cannot be read is named, the rest still arrives. */
export async function snapshot(deps: Deps) {
  const errors: Record<string, string> = {};
  const read = async (name: string, target: "server" | "launcher", path: string, timeoutMs = 20_000) => {
    try { return await must(deps, target, "GET", path, undefined, timeoutMs); }
    catch (error) { errors[name] = error instanceof Refused ? cut(error.message, 200) : "служба не отвечает"; return undefined; }
  };
  const health = await deps.local("server", "GET", "/api/health", undefined, 5000).then(r => r.status === 200, () => false);
  const bridge = await deps.local("bridge", "GET", "/health", undefined, 5000).then(r => r.status === 200, () => false);
  const launcher = await read("launcher", "launcher", "/status", 5000);
  const get = (name: string, path: string, timeoutMs?: number) => health ? read(name, "server", path, timeoutMs) : Promise.resolve(undefined);
  const [status, list, policy, money, providers, owner, sheet, secretary] = await Promise.all([
    get("status", `${OPS}/status`), health ? board(deps).catch(() => { errors.tasks = "очередь не ответила"; return undefined; }) : undefined, get("policy", `${OPS}/automation-policy`), get("money", `${OPS}/money`), get("providers", `${OPS}/provider-money`, 30_000),
    get("questions", `${OPS}/owner-questions`), get("questions", "/api/system/secretary/questions", 30_000), get("secretary", `${OPS}/secretary`)]);
  const subscription = (name: "codex" | "claude") => {
    const value = policy.policy.subscriptions[name], five = value.windows.five_hour, week = value.windows.week;
    return { enabled: value.enabled, five: value.fiveHourPercent, week: value.weeklyPercent, fiveUsed: five.stale ? null : five.usedPercent, weekUsed: week.stale ? null : week.usedPercent, fiveReset: five.resetsAt, weekReset: week.resetsAt };
  };
  const period = money?.period, all: any[] = (list?.tasks ?? []).filter((task: any) => task.view?.status !== "cancelled"), limits: Record<string, number> = { owner: 40, work: 40, failed: 25, done: 12 };
  const shown = Object.keys(limits).flatMap(group => all.filter(task => groupOf(task) === group).slice(0, limits[group]));
  return {
    v: 1, at: deps.now(),
    server: { up: health, bridge, operation: launcher?.operation && !["healthy", "error"].includes(launcher.operation.state) ? "перезапускается" : launcher?.operation?.state === "error" ? cut(launcher.operation.error, 200) : null },
    mode: status ? cut(status.mode?.label ?? status.mode?.mode, 80) : null,
    tasks: shown.map((task: any) => {
      const view = task.view ?? {};
      return { id: task.id, title: cut(task.title, 160), group: groupOf(task), status: view.status, label: view.stage && view.status !== "done" ? cut(`${view.label} · ${view.stage}`, 120) : view.label, executor: task.executor ?? null, at: task.updatedAt,
        reason: cut(view.reason, 300), next: cut(view.next, 200), main: cut(view.action?.label, 60), can: taskActions(task) };
    }),
    counts: { failed: all.filter((task: any) => groupOf(task) === "failed").length, old: oldFailures(all, deps.now()).length },
    policy: policy?.policy?.subscriptions ? { codex: subscription("codex"), claude: subscription("claude") } : null,
    money: money ? { amount: money.nominalLimit ?? null, limit: money.limit, remaining: money.remaining, raw: money.source?.raw ?? "", closed: /^Траты закрыты/.test(money.note ?? ""), note: cut(money.note, 400),
      days: period ? period.kind === "week" ? 7 : period.kind === "month" ? 30 : period.days : null } : null,
    providers: (providers?.providers ?? []).map((item: any) => ({ id: item.id, label: cut(item.label ?? item.name ?? item.id, 60), amount: item.week?.limit?.amount ?? null, currency: item.week?.limit?.currency ?? "USD", spentUsd: item.week?.spentUsd ?? 0, limitUsd: item.week?.limitUsd ?? 0 })),
    questions: [
      ...(owner?.questions ?? []).map((q: any) => ({ key: q.discussionKey, taskId: q.id, from: cut(q.agentId, 60), at: q.ownerQuestionAt ?? q.updatedAt, text: cut(`${q.title}\n\n${q.reason}`, 3000), hint: cut(q.nextStep, 600), budget: Boolean(q.budget) })),
      ...(owner?.goalQuestions ?? []).map((q: any) => ({ key: q.discussionKey, from: cut(q.by, 60), at: q.at, text: cut(`${q.title}\n\n${q.text}`, 3000), hint: "" })),
      ...(sheet?.questions ?? []).filter((q: any) => !q.answer && !q.closed).map((q: any) => ({ key: `sheet:${q.id}`, from: cut(`№${q.id} · ${q.agent}`, 80), at: null, text: cut(q.question, 3000), hint: cut(q.suggestions, 1500), digest: sha256(q.question).slice(0, 16) }))
    ].slice(0, 40),
    grants: (owner?.grantRequests ?? []).length,
    reports: (secretary?.reports ?? []).slice(0, 15).map((r: any) => ({ at: r.at, text: cut(r.text, 1500) })),
    errors
  };
}
