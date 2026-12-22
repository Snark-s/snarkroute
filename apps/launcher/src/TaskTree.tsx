import { humanError } from "./workshopResource";
import { useState } from "react";
import { DecisionDialogue } from "./DecisionDialogue";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import { taskUrl } from "./tasksModel";
import { useWorkshopResource } from "./workshopActivity";
import { WorkshopDataNotice } from "./WorkshopDataNotice";

type TaskNode = { id: string; title: string; state: string; label: string; attempts: number; current?: true; children: TaskNode[]; more?: number };
type Action = { key: string; description: string; state: string; at?: string; detail?: string };
type Check = { at: string; repeats?: number; until?: string; decision: string; reason: string; reviewer?: string; confirmed: number; total: number; criteria: Array<{ id: string; description: string; status: string; reason: string }> };
type Attempt = { n: number; executor: string; model?: string; requestedModel?: string; effort?: string; startedAt: string; endedAt?: string; minutes: number; outcome: string; error?: string; files: string[]; tools: Array<{ name: string; count: number; failed: number }>; modelCalls: number; tokens?: number; costUsd?: number; load?: { ramMiB: number; vramMiB: number; gpuPercent: number; cpuPercent: number; samples: number }; actions: Action[]; checks: Check[] };
export type Tree = { project?: { id: string; title: string }; goal?: { id: string; title: string; state: string }; parents: Array<{ id: string; title?: string; hidden?: true }>; task: TaskNode; hiddenChildren: number; stage: { label: string; status: string; next: string };
  time: { totalMinutes: number; workMinutes: number; reviewMinutes: number; waitingMinutes: number; resourceMinutes: number; pausedMinutes: number; finished: boolean }; attempts: Attempt[]; loose: { actions: Action[]; checks: Check[] };
  result?: { summary: string; accepted: boolean; files: number; branch?: string; artifact: boolean; attempt?: number }; discussions: Array<{ key: string; question: string; decided: boolean; messages: number; updatedAt: string }> };

const OUTCOME: Record<string, string> = { succeeded: "закончил работу", failed: "не вышло", cancelled: "остановлена", unknown: "исход неизвестен", running: "идёт сейчас" };
const EFFECT: Record<string, string> = { pending: "ещё не начато", started: "начато, исход не подтверждён", unknown: "исход неизвестен", confirmed: "подтверждено", refused: "не выполнено" };
const DECISION: Record<string, string> = { accept: "принято", continue: "вернуть и продолжить", change_approach: "сменить подход", wait_resource: "проверка ждёт ресурс", blocked: "остановлено", owner_action: "нужен владелец" };
const VERDICT: Record<string, string> = { confirmed: "✓", missing: "✗", unverifiable: "?" };
const at = (value?: string) => value ? new Date(value).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";

export function duration(minutes: number): string {
  if (minutes < 1) return minutes > 0 ? "меньше минуты" : "0 мин";
  const whole = Math.round(minutes), days = Math.floor(whole / 1440), hours = Math.floor(whole % 1440 / 60), rest = whole % 60;
  return [days && `${days} дн.`, hours && `${hours} ч`, !days && rest && `${rest} мин`].filter(Boolean).join(" ");
}
/** Where the time went; a part that was not measured is left out rather than shown as zero. */
export function timeLine(time: Tree["time"]): string {
  const parts = [["исполнитель", time.workMinutes], ["проверка моделью", time.reviewMinutes], ["ожидание", time.waitingMinutes], ["из него ресурсов", time.resourceMinutes], ["пауза", time.pausedMinutes]] as const;
  return [`${time.finished ? "Всего" : "С постановки"} ${duration(time.totalMinutes)}`, ...parts.filter(([, value]) => value > 0).map(([name, value]) => `${name} ${duration(value)}`)].join(" · ");
}
export function attemptLine(item: Attempt): string {
  return [`Попытка ${item.n}`, item.model ? `${item.executor} · ${item.model}` : item.executor, item.requestedModel && item.model && item.requestedModel !== item.model ? `просили ${item.requestedModel}` : "", item.effort ? `глубина ${item.effort}` : "", OUTCOME[item.outcome] ?? item.outcome, duration(item.minutes)].filter(Boolean).join(" · ");
}

const Actions = ({ items }: { items: Action[] }) => <li>Внешние действия<ul>{items.map(item => <li key={item.key + item.at}>{item.description} · {EFFECT[item.state] ?? item.state}{item.at ? ` · ${at(item.at)}` : ""}{item.detail ? <p>{item.detail}</p> : null}</li>)}</ul></li>;
const Checks = ({ items }: { items: Check[] }) => <>{items.map(item => <li key={item.at}><details><summary>Проверка {at(item.at)}{item.repeats ? ` – ${at(item.until)}, подряд ${item.repeats}` : ""} · {DECISION[item.decision] ?? item.decision} · подтверждено {item.confirmed} из {item.total}{item.reviewer ? ` · ${item.reviewer}` : ""}</summary>
  <p>{item.reason}</p><ul>{item.criteria.map(row => <li key={row.id}>{VERDICT[row.status] ?? "?"} {row.description}{row.reason ? <p>{row.reason}</p> : null}</li>)}</ul></details></li>)}</>;
function Node({ node }: { node: TaskNode }) {
  const line = <>{node.current ? <strong>{node.title}</strong> : <a href={taskUrl(node.id)}>{node.title}</a>} · {node.label}{node.attempts ? ` · попыток ${node.attempts}` : ""}</>;
  return <li>{node.children.length ? <details><summary>{line} · подзадач {node.children.length + (node.more ?? 0)}</summary><ul>{node.children.map(child => <Node key={child.id} node={child} />)}{node.more ? <li>и ещё {node.more}</li> : null}</ul></details> : line}</li>;
}

export function TaskTreeBody({ tree, apiBase }: { tree: Tree; apiBase: string }) {
  const [talk, setTalk] = useState("");
  return <div className="taskTree">
    <ul className="taskTreePath">
      <li>Проект: {tree.project?.title ?? "не указан"}</li>
      <li>Цель: {tree.goal?.title ?? "не указана"}</li>
      {tree.parents.map(parent => <li key={parent.id}>Входит в: {parent.hidden ? "поручение другого агента" : <a href={taskUrl(parent.id)}>{parent.title}</a>}</li>)}
    </ul>
    <p><strong>{tree.stage.status}</strong> · {tree.stage.label}. {tree.stage.next}</p>
    <p>{timeLine(tree.time)}</p>
    {tree.task.children.length ? <><h5>Подзадачи</h5><ul>{tree.task.children.map(child => <Node key={child.id} node={child} />)}{tree.task.more ? <li>и ещё {tree.task.more}</li> : null}</ul></> : null}
    {tree.hiddenChildren ? <p>Ещё {tree.hiddenChildren} принадлежат другим агентам.</p> : null}
    <h5>Попытки</h5>
    {tree.attempts.length ? <ul>{tree.attempts.map(item => <li key={item.n}><details><summary>{attemptLine(item)}</summary><ul>
      <li>Начата {at(item.startedAt)}{item.endedAt ? `, закончена ${at(item.endedAt)}` : ""}</li>
      {item.error ? <li>Ошибка: {item.error}</li> : null}
      {item.modelCalls ? <li>Обращений к модели {item.modelCalls}{item.tokens ? ` · токенов ${item.tokens.toLocaleString("ru-RU")}` : ""}{item.costUsd ? ` · $${item.costUsd}` : ""}</li> : null}
      {item.load ? <li>{loadLine(item.load)}</li> : null}
      {item.tools.length ? <li>Инструменты: {item.tools.slice(0, 12).map(tool => `${tool.name} ×${tool.count}${tool.failed ? ` (отказов ${tool.failed})` : ""}`).join(", ")}</li> : null}
      {item.files.length ? <li>Изменённых файлов {item.files.length}: {item.files.slice(0, 20).join(", ")}</li> : null}
      {item.actions.length ? <Actions items={item.actions} /> : null}
      <Checks items={item.checks} />
      {!item.checks.length && item.endedAt ? <li>Отдельной проверки этой попытки нет</li> : null}
    </ul></details></li>)}</ul> : <p>Запусков ещё не было.</p>}
    {tree.loose.actions.length || tree.loose.checks.length ? <><h5>Без привязки к попытке</h5><ul>{tree.loose.actions.length ? <Actions items={tree.loose.actions} /> : null}<Checks items={tree.loose.checks} /></ul></> : null}
    <h5>Результат</h5>
    {tree.result ? <p>{tree.result.accepted ? "Принят" : "Ещё не принят"}{tree.result.files ? ` · файлов ${tree.result.files}` : ""}{tree.result.branch ? ` · ветка ${tree.result.branch}` : ""}<br />{tree.result.summary || "Исполнитель не оставил описания."}</p> : <p>Результата пока нет.</p>}
    {tree.discussions.length ? <><h5>Обсуждения</h5><ul>{tree.discussions.map(item => <li key={item.key}><details onToggle={event => { const open = event.currentTarget.open; setTalk(current => open ? item.key : current === item.key ? "" : current); }}>
      <summary>{item.question} · {item.decided ? "решение принято" : `сообщений ${item.messages}`} · {at(item.updatedAt)}</summary>{talk === item.key ? <DecisionDialogue apiBase={apiBase} questionKey={item.key} question={item.question} readOnly /> : null}</details></li>)}</ul></> : null}
  </div>;
}

/** Closed by default: the tree is read only when the owner opens it. */
export function TaskTree({ apiBase, taskId, running }: { apiBase: string; taskId: string; running?: boolean }) {
  const [open, setOpen] = useState(false);
  const { revision, hasToken } = useOwnerSession();
  const url = `/api/agent-ops/tasks/${encodeURIComponent(taskId)}/tree`;
  const view = useWorkshopResource(apiBase + url + "@" + revision, signal => workshopRequest<{ tree: Tree }>(apiBase, url, { signal }, true, 20_000),
    { enabled: open && hasToken, interval: running ? 10_000 : 60_000, changeEvent: "snarkroute:agent-ops-changed" });
  return <details onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
    <summary>Дерево поручения: проект, цель, подзадачи, попытки и проверки</summary>
    {open ? <><WorkshopDataNotice data={view} />{view.value ? <TaskTreeBody tree={view.value.tree} apiBase={apiBase} /> : null}</> : null}
  </details>;
}

/** Peaks of the started program with everything it launched. */
export function loadLine(load: NonNullable<Attempt["load"]>): string {
  const gib = (mib: number) => mib < 1024 ? `${Math.round(mib)} МБ` : `${(mib / 1024).toFixed(1).replace(".", ",")} ГБ`;
  return [`Память до ${gib(load.ramMiB)}`, load.vramMiB ? `видеопамять до ${gib(load.vramMiB)}` : "", load.gpuPercent ? `GPU до ${Math.round(load.gpuPercent)}%` : "", load.cpuPercent ? `процессор до ${Math.round(load.cpuPercent)}%` : ""].filter(Boolean).join(", ") + ` · замеров ${load.samples}`;
}

/** Words added to an unfinished task: the next executor reads them, nothing starts because of them. */
export function TaskClarifyControl({ apiBase, task, onDone }: { apiBase: string; task: { id: string; state: string }; onDone: () => void }) {
  const [text, setText] = useState(""), [status, setStatus] = useState(""), [busy, setBusy] = useState(false);
  if (["verified", "failed", "cancelled"].includes(task.state)) return null;
  const send = async () => {
    setBusy(true); setStatus("");
    try { await workshopRequest(apiBase, `/api/agent-ops/tasks/${encodeURIComponent(task.id)}/clarify`, { method: "POST", body: JSON.stringify({ text: text.trim() }) }, true, 20_000); setText(""); setStatus("Уточнение сохранено. Его увидит следующий исполнитель."); onDone(); }
    catch (error) { setStatus(humanError(error, "Не удалось сохранить уточнение.")); }
    finally { setBusy(false); }
  };
  return <details><summary>Уточнить</summary>
    <form className="secretaryForm" onSubmit={event => { event.preventDefault(); void send(); }}>
      <textarea required rows={3} maxLength={6000} aria-label="Уточнение к поручению" placeholder="Что добавить или понять иначе" value={text} disabled={busy} onChange={event => setText(event.target.value)} />
      <button type="submit" className="secretaryButton" disabled={busy || !text.trim()}>Сохранить уточнение</button></form>
    {status ? <p role="status">{status}</p> : null}</details>;
}

/** An accepted result can still be sent back: the remarks are saved in the task and nothing starts by itself. */
export function TaskReworkControl({ apiBase, task, reviewId, onDone }: { apiBase: string; task: { id: string; state: string }; reviewId?: string; onDone: () => void }) {
  const [note, setNote] = useState(""), [status, setStatus] = useState(""), [busy, setBusy] = useState(false);
  if (task.state !== "verified" || !reviewId) return null;
  const send = async () => {
    setBusy(true); setStatus("");
    try { await workshopRequest(apiBase, `/api/agent-ops/tasks/${encodeURIComponent(task.id)}/owner-review`, { method: "POST", body: JSON.stringify({ reviewId, decision: "rework", note: note.trim() }) }, true, 20_000); setNote(""); setStatus("Замечания сохранены. Выбери исполнителя, чтобы продолжить."); onDone(); }
    catch (error) { setStatus(humanError(error, "Не удалось вернуть на доработку.")); }
    finally { setBusy(false); }
  };
  return <details><summary>Вернуть на доработку</summary>
    <form className="secretaryForm" onSubmit={event => { event.preventDefault(); void send(); }}>
      <textarea required rows={3} maxLength={6000} aria-label="Что нужно доделать" placeholder="Что нужно доделать" value={note} disabled={busy} onChange={event => setNote(event.target.value)} />
      <button type="submit" className="secretaryButton" disabled={busy || !note.trim()}>Вернуть на доработку</button></form>
    {status ? <p role="status">{status}</p> : null}</details>;
}

/** The owner's own limit for this task; the server keeps the counters, the history and the ceiling of his policy. */
export function TaskBudgetEditor({ apiBase, task, onDone }: { apiBase: string; task: { id: string; state: string; taskBudget?: { activeMinutesLimit?: number; activeMinutesUsed?: number } }; onDone: () => void }) {
  const limit = Math.round(task.taskBudget?.activeMinutesLimit ?? 0), [minutes, setMinutes] = useState(""), [reason, setReason] = useState(""), [status, setStatus] = useState(""), [busy, setBusy] = useState(false);
  if (!limit || ["verified", "failed", "cancelled", "running", "awaiting_verification"].includes(task.state)) return null;
  const save = async () => {
    setBusy(true); setStatus("");
    try { await workshopRequest(apiBase, `/api/agent-ops/tasks/${encodeURIComponent(task.id)}/budget`, { method: "POST", body: JSON.stringify({ budget: { activeMinutes: Number(minutes) }, reason: reason.trim() }) }, true, 20_000); setStatus(`Новый предел ${minutes} мин. Уже потраченное сохранено.`); setMinutes(""); setReason(""); onDone(); }
    catch (error) { setStatus(humanError(error, "Не удалось изменить бюджет.")); }
    finally { setBusy(false); }
  };
  return <details><summary>Бюджет времени: {limit} мин, потрачено {Math.round(task.taskBudget?.activeMinutesUsed ?? 0)}</summary>
    <form className="secretaryForm" onSubmit={event => { event.preventDefault(); void save(); }}>
      <input type="number" min={1} max={600} required aria-label="Новый предел, минут" placeholder="Новый предел, минут" value={minutes} disabled={busy} onChange={event => setMinutes(event.target.value)} />
      <input required maxLength={500} aria-label="Почему меняешь бюджет" placeholder="Почему" value={reason} disabled={busy} onChange={event => setReason(event.target.value)} />
      <button type="submit" className="secretaryButton" disabled={busy || !minutes || !reason.trim()}>Изменить бюджет</button></form>
    {status ? <p role="status">{status}</p> : null}</details>;
}
