/**
 * D-28: pure helpers of the owner's dispatch panel. Quota bars show what is LEFT (100 − used), only from the
 * shared quota ledger; with no report or a stale one the bar is grey-hatched and no number is invented.
 */
export type QuotaWindowView = { id: string; label: string; usedPercent: number | null; remainingPercent: number | null; resetsAt: string | null; observedAt: string | null; stale: boolean };
export type QuotaView = { scope: "plan" | "none"; state: string; windows: QuotaWindowView[]; exhausted: boolean; resetsAt: string | null; source: string | null; observedAt: string | null; note: string };
export type AdvancedModel = { id: string; label: string; description?: string; efforts: string[]; defaultEffort?: string; available: boolean; reason?: string; resolvedModel?: string; cliDefault?: boolean };
export type ExecutorBlocker = { kind: "disabled" | "not_connected" | "auth" | "quota" | "busy" | "limit" | "no_transport"; reason: string; retryAt?: string };
export type AdvancedExecutorView = {
  id: string; label: string; enabled: boolean; transport: string; registered: true; connected: boolean; available: boolean;
  blocker?: ExecutorBlocker; connection: { installed: boolean | null; authenticated: boolean | null; detail?: string; checkedAt?: string };
  busy: { activeRuns: number; limit: number; tasks: string[] }; quota: QuotaView; automationNote?: string; models: AdvancedModel[]; modelsError?: string;
};

export type Band = "green" | "yellow" | "red" | "unknown";

/** > 50 % left — green, 20–50 % — yellow, < 20 % — red; no data or stale data — unknown (grey, hatched). */
export function quotaBand(window: Pick<QuotaWindowView, "remainingPercent" | "stale"> | undefined): Band {
  if (!window || window.remainingPercent === null || window.stale) return "unknown";
  if (window.remainingPercent > 50) return "green";
  if (window.remainingPercent >= 20) return "yellow";
  return "red";
}

/** The two bars of a row, always 5 hours then week; a missing window is an unknown bar, not a full one. */
export function quotaBars(quota: QuotaView): Array<{ id: string; label: string; band: Band; width: number; text: string; title: string }> {
  return (["five_hour", "week"] as const).map(id => {
    const window = quota.windows.find(item => item.id === id);
    const label = id === "five_hour" ? "5 ч" : "нед.";
    const band = quotaBand(window);
    if (!window || window.remainingPercent === null) return { id, label, band, width: 100, text: `${label}: нет данных`, title: `${label}: провайдер не сообщил остаток` };
    const reset = window.resetsAt ? `, сброс ${formatTime(window.resetsAt)}` : "";
    const seen = window.observedAt ? `, данные от ${formatTime(window.observedAt)}` : "";
    return { id, label, band, width: Math.max(0, Math.min(100, window.remainingPercent)),
      text: `${label}: ${window.remainingPercent}%${window.stale ? " (устарело)" : ""}`,
      title: `${window.label}: осталось ${window.remainingPercent}% (израсходовано ${window.usedPercent}%)${reset}${seen}${window.stale ? " — данные устарели" : ""}` };
  });
}

const BLOCKER_LABELS: Record<ExecutorBlocker["kind"], string> = {
  disabled: "отключён", not_connected: "не подключён", auth: "нужен вход", quota: "квота исчерпана", busy: "занят", limit: "лимит запросов", no_transport: "нет способа передачи"
};

/** Short badge of the row: one fact, kept apart from the quota bars (busy is not exhausted, not connected is not busy). */
export function executorBadge(view: AdvancedExecutorView): { text: string; tone: "ok" | "wait" | "bad" } {
  if (view.blocker) return { text: BLOCKER_LABELS[view.blocker.kind], tone: view.blocker.kind === "busy" || view.blocker.kind === "limit" ? "wait" : "bad" };
  return { text: "доступен", tone: "ok" };
}

export function executorTooltip(view: AdvancedExecutorView): string {
  const lines = [view.label, `Передача: ${view.transport}`];
  lines.push(`Подключение: ${view.connection.installed === false ? "не установлен" : view.connection.authenticated === false ? "нет входа" : view.connected ? "подключён" : "не проверено"}${view.connection.detail ? ` (${view.connection.detail})` : ""}`);
  if (view.blocker) lines.push(`Сейчас нельзя: ${view.blocker.reason}${view.blocker.retryAt ? ` · после ${formatTime(view.blocker.retryAt)}` : ""}`);
  lines.push(`Занятость: ${view.busy.activeRuns}/${view.busy.limit}${view.busy.tasks.length ? ` (${view.busy.tasks.join(", ")})` : ""}`);
  for (const bar of quotaBars(view.quota)) lines.push(bar.title);
  if (view.quota.scope === "plan") lines.push("Квота общая для всех моделей этой подписки.");
  if (view.quota.note) lines.push(view.quota.note);
  if (view.automationNote) lines.push(view.automationNote);
  return lines.join("\n");
}

export type Choice = { executor: string; model: string; effort?: string };
const CHOICE_KEY = "snarkroute.dispatchChoice";

/** The last choice is remembered but never forced: an executor or model that is gone falls back to the first live one. */
export function resolveChoice(saved: Partial<Choice> | undefined, executors: AdvancedExecutorView[]): Choice | undefined {
  const enabled = executors.filter(view => view.enabled);
  const executor = enabled.find(view => view.id === saved?.executor) ?? enabled.find(view => view.available) ?? enabled[0];
  if (!executor) return undefined;
  const sameExecutor = executor.id === saved?.executor;
  const model = (sameExecutor ? executor.models.find(item => item.id === saved?.model && item.available) : undefined) ?? executor.models.find(item => item.available) ?? executor.models[0];
  if (!model) return { executor: executor.id, model: "" };
  const effort = sameExecutor && saved?.model === model.id && saved.effort && model.efforts.includes(saved.effort) ? saved.effort : model.defaultEffort && model.efforts.includes(model.defaultEffort) ? model.defaultEffort : undefined;
  return { executor: executor.id, model: model.id, effort };
}

export function loadChoice(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): Partial<Choice> | undefined {
  try { const value = JSON.parse(storage?.getItem(CHOICE_KEY) ?? "null"); return value && typeof value === "object" ? value : undefined; } catch { return undefined; }
}

export function saveChoice(choice: Choice, storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage): void {
  try { storage?.setItem(CHOICE_KEY, JSON.stringify(choice)); } catch { /* private mode: nothing to remember */ }
}

/** One key per click: a repeated or double click with the same key never starts a second run. */
export function newRequestKey(taskId: string): string {
  const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `owner:${taskId}:${random}`.replace(/[^A-Za-z0-9:_.-]/g, "").slice(0, 120);
}

/**
 * D-28 clarification of 21.12.2026: what the two buttons may do right now. «Запустить сейчас» keeps its old
 * conditions, so a busy or unauthenticated executor still refuses it; «В очередь» saves one future authorization and
 * therefore tolerates a blocker the dispatcher can re-check later — but never a disabled executor, a missing transport
 * or a model the executor does not offer.
 */
export function dispatchAbility(input: {
  owner: boolean; blocked?: string | null; busy?: boolean; grantMissing?: boolean;
  executor?: Pick<AdvancedExecutorView, "enabled" | "blocker"> | undefined; model?: Pick<AdvancedModel, "available" | "reason"> | undefined;
}): { canSend: boolean; canQueue: boolean; reason?: string } {
  const { owner, blocked, busy, grantMissing, executor, model } = input;
  if (!owner) return { canSend: false, canQueue: false, reason: "Отправлять исполнителю может только владелец." };
  if (busy) return { canSend: false, canQueue: false, reason: "Предыдущее действие ещё выполняется." };
  if (blocked) return { canSend: false, canQueue: false, reason: blocked };
  if (!executor) return { canSend: false, canQueue: false, reason: "Исполнитель не выбран." };
  if (!executor.enabled) return { canSend: false, canQueue: false, reason: "Исполнитель отключён владельцем." };
  if (!model) return { canSend: false, canQueue: false, reason: "Модель не выбрана." };
  if (!model.available) return { canSend: false, canQueue: false, reason: `Модель недоступна: ${model.reason ?? "без причины от исполнителя"}.` };
  if (grantMissing) return { canSend: false, canQueue: false, reason: "Нужно явное разрешение на Bash и сеть для этой отправки." };
  const kind = executor.blocker?.kind;
  if (kind === "disabled" || kind === "no_transport") return { canSend: false, canQueue: false, reason: executor.blocker!.reason };
  if (kind) return { canSend: false, canQueue: true, reason: executor.blocker!.reason };
  return { canSend: true, canQueue: true };
}

/** The one word the owner reads above the two buttons: what is possible with this executor right now, and why. */
export function availabilityLabel(ability: Pick<ReturnType<typeof dispatchAbility>, "canSend" | "canQueue">): "Можно запустить" | "Ожидает" | "Недоступно" {
  if (ability.canSend) return "Можно запустить";
  return ability.canQueue ? "Ожидает" : "Недоступно";
}

/** Executors that need a separate yes for every sending are never chosen for the owner. */
const ASKS_EVERY_TIME = ["freehand_cli"];

/**
 * «Подготовить и отправить»: who gets the order without opening the card. The system's advice first; when nobody is
 * free right now, the owner's own last choice if it can wait in the queue. Otherwise nobody: the order stays prepared.
 */
export function automaticChoice(recommended: { executor: string; model?: string; effort?: string; available: boolean } | undefined,
  saved: Partial<Choice> | undefined, executors: AdvancedExecutorView[]): Choice | undefined {
  if (recommended?.available && recommended.model && !ASKS_EVERY_TIME.includes(recommended.executor)) {
    return { executor: recommended.executor, model: recommended.model, effort: recommended.effort };
  }
  const executor = executors.find(view => view.id === saved?.executor);
  const model = executor?.models.find(item => item.id === saved?.model);
  if (!executor || !model || ASKS_EVERY_TIME.includes(executor.id)) return undefined;
  if (executor.blocker && !["busy", "quota", "limit"].includes(executor.blocker.kind)) return undefined;
  if (!dispatchAbility({ owner: true, executor, model }).canQueue) return undefined;
  return { executor: executor.id, model: model.id, effort: saved?.effort && model.efforts.includes(saved.effort) ? saved.effort : undefined };
}

export const DISPATCH_STATE_LABELS: Record<string, string> = {
  scheduled: "в очереди", sending: "отправляется", accepted: "принята исполнителем", running: "выполняется", finished: "попытка завершена", failed: "ошибка", refused: "отказ", withdrawn: "отозвана"
};

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}
