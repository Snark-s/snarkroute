import { sha256 } from "./crypto";

/**
 * D-37: what the phone may ask for, and nothing else. Every command goes through the same owner routes as the Workshop
 * page, so their guards stay in force: an external action in flight refuses a restart, a paid API stays closed to an
 * order, one source keeps the money limit. There is no path, shell or arbitrary URL here.
 */
export type Reply = { status: number; body: any };
export type Local = (target: "server" | "launcher" | "bridge", method: "GET" | "POST" | "PUT", path: string, body?: unknown, timeoutMs?: number) => Promise<Reply>;
export type Deps = { local: Local; sleep: (ms: number) => Promise<void>; now: () => number };
export type Outcome = { ok: boolean; text: string };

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

export const COMMANDS: Record<string, (args: any, deps: Deps, id: string) => Promise<string>> = {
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
  "task.send": (args, deps, id) => sendTask(deps, taskId(args.taskId), `owner:pult:${id}`),
  async "task.pause"(args, deps) { await must(deps, "server", "POST", `${OPS}/tasks/${taskId(args.taskId)}/pause`, {}, 30_000); return "Пауза поставлена."; },
  async "task.resume"(args, deps) { await must(deps, "server", "POST", `${OPS}/tasks/${taskId(args.taskId)}/resume`, {}, 30_000); return "Задача продолжается."; },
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
    const text = await run(args && typeof args === "object" ? args : {}, deps, id);
    return { ok: !text.startsWith("Поручение сохранено, но"), text };
  } catch (error) {
    return { ok: false, text: error instanceof Refused ? error.message : "SnarkRoute не ответил. Проверь состояние перед повтором." };
  }
}

const cut = (value: unknown, max: number) => { const text = String(value ?? "").trim(); return text.length > max ? `${text.slice(0, max - 1)}…` : text; };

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
  const [status, policy, money, providers, owner, sheet, secretary] = await Promise.all([
    get("status", `${OPS}/status`), get("policy", `${OPS}/automation-policy`), get("money", `${OPS}/money`), get("providers", `${OPS}/provider-money`, 30_000),
    get("questions", `${OPS}/owner-questions`), get("questions", "/api/system/secretary/questions", 30_000), get("secretary", `${OPS}/secretary`)]);
  const subscription = (name: "codex" | "claude") => {
    const value = policy.policy.subscriptions[name], five = value.windows.five_hour, week = value.windows.week;
    return { enabled: value.enabled, five: value.fiveHourPercent, week: value.weeklyPercent, fiveUsed: five.stale ? null : five.usedPercent, weekUsed: week.stale ? null : week.usedPercent, fiveReset: five.resetsAt, weekReset: week.resetsAt };
  };
  const period = money?.period;
  return {
    v: 1, at: deps.now(),
    server: { up: health, bridge, operation: launcher?.operation && !["healthy", "error"].includes(launcher.operation.state) ? "перезапускается" : launcher?.operation?.state === "error" ? cut(launcher.operation.error, 200) : null },
    mode: status ? cut(status.mode?.label ?? status.mode?.mode, 80) : null,
    tasks: (status?.tasks ?? []).slice(0, 40).map((task: any) => {
      const view = task.view ?? {}, active = ["running", "queued", "checking", "fixing"].includes(view.status), send = view.action?.kind === "dispatch";
      return { id: task.id, title: cut(task.title, 160), status: view.status, label: view.label, executor: task.executor ?? null, reason: cut(view.reason, 300), next: cut(view.next, 200), ended: ["done", "cancelled"].includes(view.status),
        can: [...(send ? ["send"] : []), ...(active && !send && !task.clientBound ? ["pause"] : []), ...(view.status === "paused" && !send ? ["resume"] : [])] };
    }),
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
