import { humanError } from "./workshopResource";
import { boardAnswers, boardSections, STATUS_ICON, viewOf } from "./taskGuide";
import { Folded, useWorkshopResource } from "./workshopActivity";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import type { DataSnapshot } from "./workshopResource";
import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, LoaderCircle, Plus, RefreshCw, X } from "lucide-react";
import { call as agentOpsRequest, useAgentOpsStatus, requestOwnerLogin } from "./AgentOpsPanel";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import { AdvancedDispatchPanel } from "./AdvancedDispatch";
import { SecretaryBotPanel } from "./SecretaryBotPanel";
import type { AttentionRow } from "./attention";
import { ProgressNote, TaskLinks } from "./TaskLinks";
import { launchQueue, moveQueueRank, taskUrl, attemptChips, readBoardPages, closedGoal, goalBucket, needsOwnerReview, OWNER_JOB, regularJobOf, reviewerLabels, taskGroups, manualStatus, dispatchNeedsReconciliation, usageByBucket, ownerAccepted, modelLabel, workerLabel, type Bucket, type Job, type QueueTask } from "./tasksModel";
import "./GoalsPanel.css";

type Stage = { id: string; title: string; state: string; reason: string; after: string[]; agentId: string; updatedAt: string };
type Progress = { total: number; verified: number; failed: number; cancelled: number; active: number; needsOwner: number; percent: number; status: string };
type Goal = { id: string; title: string; description?: string; source: string; createdBy: string; assignee: string; state: "active" | "done" | "cancelled"; priority: number; deadline?: string; createdAt: string; updatedAt: string; note?: string; progress: Progress; stages: Stage[];
  paused?: { note?: string }; ownerAdopted?: { at: string };
  ownerQuestion?: { reason: string; text: string; at: string; by: string }; ownerAnswers?: Array<{ question: string; answer: string; at: string }>;
  measures?: Array<{ id: string; label: string; done: boolean; value?: string; checkedAt: string; source: string }> };

/** Progress line: measured conditions of the criterion first; accepted stages only when nothing was measured. */
export function goalStateText(goal: Pick<Goal, "progress" | "measures" | "paused">): string {
  const { progress, measures } = goal;
  if (measures?.length) return `выполнено ${measures.filter(m => m.done).length} из ${measures.length}: ${measures.map(m => `${m.done ? "✓" : "✗"} ${m.label}${m.value ? ` (${m.value})` : ""}`).join(" · ")}`;
  const counted = progress.total - progress.cancelled;
  if (goal.paused && counted) return `Этапов принято ${progress.verified} из ${counted}, незавершённых ${progress.active}`;
  return !counted ? "не начата" : `${STATUS[progress.status] ?? progress.status}: принято ${progress.verified} из ${counted}${progress.failed ? `, не вышло ${progress.failed}` : ""}${progress.needsOwner ? `, ждут тебя ${progress.needsOwner}` : ""}`;
}
const OWNER_REASON: Record<string, string> = { needs_money: "нужны деньги", owner_decision: "нужно твоё решение", external_barrier: "внешний барьер", unobtainable_info: "нужны сведения" };
/** Only these programs can hold a question to the owner; a silent list of finished songs is not a reason to doubt his decisions. */
const ASKING = new Set(["tove", "factory", "persona", "jabberwock"]);
type ProjectionFeed = { label: string; ok: boolean; lastSuccessAt?: string; error?: string; note?: string };
type SourceCoverage = { id: string; label: string; coverage: "tasks" | "partial" | "separate" | "none"; store?: string; note: string };
type WorkView = { items: Projected[]; sources: Record<string, ProjectionFeed>; coverage?: SourceCoverage[] };
type Projected = { system: string; url?: string; /** The task doing this very work, when the server found it. */ task?: { id: string; title: string; state: string }; taskId?: string; goalId?: string; externalId: string; title: string; state: string; detail?: string; progress?: string; updatedAt: string };
const PROJECTED: Record<string, string> = { needs_owner: "нужен ты", stalled: "застряло", active: "в работе", waiting: "ждёт", failed: "не вышло", done: "готово" };
type Letter = { id: string; from: string; subject: string; body: string; at: string; taskId?: string; goalId?: string };
type Report = { id: string; at: string; goalId?: string; kind: string; text: string };

const STATE: Record<string, string> = {
  queued: "в очереди", waiting_window: "ждёт окна", waiting_resources: "ждёт ресурсов", waiting_executor: "ждёт исполнителя", running: "в работе",
  awaiting_verification: "на приёмке", verified: "принято", failed: "не вышло", cancelled: "отменено", blocked: "нужен ты", paused: "на паузе", unknown_outcome: "исход неясен"
};
const STATUS: Record<string, string> = { no_stages: "этапов пока нет", in_progress: "в работе", needs_owner: "нужен ты", all_accepted: "все этапы приняты", stalled: "застряла" };
const SOURCE: Record<string, string> = { workshop: "из Мастерской", chatgpt: "из ChatGPT", telegram: "из Telegram", agent: "агент", mcp: "агент через MCP" };
const TERMINAL = new Set(["verified", "failed", "cancelled"]);
const WHO: Record<string, string> = { owner: "ты", "app:buzha": "Бужа", "app:tove": "Шорёк", "app:secretary": "Секретарь", "app:factory": "Фабрика" };
const who = (id: string) => WHO[id] ?? (id.startsWith("mcp:") ? `агент через MCP (${id.slice(4, 30)})` : id.startsWith("task:") ? "подзадача" : id);

async function call<T>(apiBase: string, path: string, method = "GET", body?: unknown): Promise<T> {
  return workshopRequest<T>(apiBase, "/api/agent-ops" + path, {
    method, body: body ? JSON.stringify(body) : undefined,
  }, true, 20_000);
}

/** The confirmation criterion is the line «Критерий: …» of the goal text; the rest is detail shown on demand. */
export function splitGoalText(description?: string): { criterion?: string; details: string } {
  const lines = (description ?? "").split("\n");
  const index = lines.findIndex(line => /^\s*Критерий( успеха| подтверждения)?\s*:/i.test(line));
  if (index < 0) return { details: (description ?? "").trim() };
  return { criterion: lines[index]!.replace(/^[^:]*:\s*/, "").trim(), details: lines.filter((_, at) => at !== index).join("\n").trim() };
}
export function deadlineText(deadline: string | undefined, now = Date.now()): { date: string; left: string; late: boolean } | undefined {
  const at = deadline ? Date.parse(deadline) : NaN;
  if (!Number.isFinite(at)) return undefined;
  const days = Math.ceil(Math.abs(at - now) / 86_400_000);
  return { date: new Date(at).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" }), late: at < now,
    left: at < now ? `просрочено на ${days} дн.` : days <= 1 ? "меньше суток" : `осталось ${days} дн.` };
}
const byDeadline = (a: Goal, b: Goal) => (Date.parse(a.deadline ?? "") || Infinity) - (Date.parse(b.deadline ?? "") || Infinity) || a.createdAt.localeCompare(b.createdAt);
const when = (iso?: string) => iso ? new Date(iso).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";

async function readTaskBoard(apiBase: string, pages: number, signal: AbortSignal) {
  // Stages and tasks must be grouped together. External sources can finish independently.
  const [goalList, board] = await Promise.all([
    workshopRequest<{ goals: Goal[] }>(apiBase, "/api/agent-ops/goals?limit=200", { signal }, true, 20_000),
    readBoardPages((offset, limit) => workshopRequest(apiBase, `/api/agent-ops/tasks?view=board&limit=${limit}&offset=${offset}`, { signal }, true, 20_000), pages)
  ]);
  return { ...board, goals: goalList.goals };
}

type Board = Awaited<ReturnType<typeof readTaskBoard>>;

function FeedNotice({ label, data }: { label: string; data: DataSnapshot<unknown> }) {
  if (data.state === "ready" || data.state === "empty") return null;
  return <div className="taskFeedNotice"><strong>{label}</strong><WorkshopDataNotice data={data} /></div>;
}

function useTaskFeed<T>(apiBase: string, path: string) {
  const { revision, hasToken } = useOwnerSession();
  const url = "/api/agent-ops/" + path;
  return useWorkshopResource(apiBase + url + "@" + revision,
    signal => workshopRequest<T>(apiBase, url, { signal }, true, 20_000),
    { enabled: hasToken, interval: 30_000 });
}

/** Owner, 30.11.2026: mine first, then regular work, then who spends what; everything else is folded as «Служебное». */
export function GoalsPanel({ apiBase, secretaryPending, attentionRows = [], onOpenSecretary }: { apiBase: string; secretaryPending?: number; attentionRows?: AttentionRow[]; onOpenSecretary?: () => void }) {
  const { revision, hasToken } = useOwnerSession();
  const scope = apiBase + "/api/agent-ops/tasks@" + revision;
  const [range, setRange] = useState<{ pages: number; scope?: string; previous?: Board }>({ pages: 1 });
  const pages = range.scope === scope ? range.pages : 1;
  const board = useWorkshopResource(scope + "?pages=" + pages, signal => readTaskBoard(apiBase, pages, signal),
    { enabled: hasToken, interval: 30_000, changeEvent: "snarkroute:agent-ops-changed" });
  // Keep the previous page visible during pagination, never through a change of access.
  const allowPrevious = hasToken && range.scope === scope && board.state !== "unauthorized" && board.state !== "forbidden";
  const view = board.value ?? (allowPrevious ? range.previous : undefined);
  const { tasks = [], goals, total = 0, loadIssues } = view ?? {};
  const registry = useTaskFeed<WorkView>(apiBase, "registry");
  const schedules = useTaskFeed<{ jobs: Job[] }>(apiBase, "schedules");
  const secretary = useTaskFeed<{ reports: Report[] }>(apiBase, "secretary");
  const work: WorkView = registry.value ?? { items: [], sources: {} };
  const jobs = schedules.value?.jobs ?? [];
  const reports = secretary.value?.reports ?? [];
  const [handoffTask, setHandoffTask] = useState<{ id: string; title: string }>();
  useEffect(() => {
    if (board.state === "forbidden" || board.state === "unauthorized" || !hasToken) setHandoffTask(undefined);
  }, [board.state, hasToken]);
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});
  const { status: opsStatus } = useAgentOpsStatus(apiBase);
  const handoffRequest = useCallback(<T,>(path: string, init?: RequestInit) => agentOpsRequest<T>(apiBase, path, init), [apiBase]);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const taskBusy = board.state === "ready" ? busy : "loading";
  const workBusy = (item: Projected) => Boolean(busy) || registry.state !== "ready" || work.sources[item.system]?.ok !== true;
  useEffect(() => {
    if (range.previous && (board.value || !allowPrevious)) setRange({ pages, scope });
  }, [range.previous, board.value, allowPrevious, pages, scope]);
  // The page ends at the bottom of the window: its height is measured from where it starts, the columns scroll inside.
  const pageRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const fit = () => { const el = pageRef.current; if (el) el.style.height = `${Math.max(520, window.innerHeight - (el.getBoundingClientRect().top + window.scrollY) - 16)}px`; };
    fit(); const late = window.setTimeout(fit, 300); window.addEventListener("resize", fit);
    return () => { window.clearTimeout(late); window.removeEventListener("resize", fit); };
  }, []);

  const refresh = useCallback(() => {
    board.refresh();
    registry.refresh();
    schedules.refresh();
    secretary.refresh();
  }, [board.refresh, registry.refresh, schedules.refresh, secretary.refresh]);

  const handoffChanged = useCallback(() => { void refresh(); window.dispatchEvent(new Event("snarkroute:agent-ops-changed")); }, [refresh]);
  const openHandoff = (task: { id: string; title: string }) => setHandoffTask({ id: task.id, title: task.title });

  async function act(key: string, run: () => Promise<string>) {
    if (busy) return;
    setBusy(key); setError(""); setNotice("");
    try { setNotice(await run()); refresh(); }
    catch (reason) { setError(humanError(reason, "Не получилось.")); }
    finally { setBusy(""); }
  }
  const create = () => act("create", async () => {
    const text = [title.trim(), description.trim()].filter(Boolean).join("\n");
    await call(apiBase, "/secretary/messages", "POST", { text, source: "workshop", requestKey: `workshop:${Date.now()}` });
    setTitle(""); setDescription("");
    return `Секретарь принял цель «${title.trim()}»: раскладывает её на этапы и раздаёт очереди.`;
  });
  const close = (goal: Goal, state: "done" | "cancelled") => act(goal.id, async () => {
    await call(apiBase, `/goals/${goal.id}/close`, "POST", { state });
    return state === "done" ? `Цель «${goal.title}» закрыта как достигнутая.` : `Цель «${goal.title}» отменена вместе с незавершёнными этапами.`;
  });
  const stop = (task: QueueTask) => act(task.id, async () => {
    await call(apiBase, `/tasks/${task.id}/cancel`, "POST", {});
    return `Задача «${task.title}» остановлена.`;
  });
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const answer = (item: Projected, dismiss: boolean) => act(item.externalId, async () => {
    if (workBusy(item)) throw new Error("Дождись обновления внешнего реестра.");
    const text = dismiss ? "снять — неактуально" : (answers[item.externalId] ?? "").trim();
    if (!text) throw new Error("Напиши ответ или нажми «Снять».");
    await call(apiBase, "/mail", "POST", { to: `app:${item.system}`, subject: `Ответ владельца: ${item.externalId}`, body: text });
    setAnswers(current => { const next = { ...current }; delete next[item.externalId]; return next; });
    return dismiss ? `Вопрос «${item.title}» снят: Шорёк закроет его в ближайший цикл.` : "Ответ отправлен Шорьку: применит в ближайший цикл.";
  });

  const goalMap = new Map((goals ?? []).map(goal => [goal.id, goal]));
  const taskMap = new Map(tasks.map(task => [task.id, task]));
  const active = (goals ?? []).filter(goal => goal.state === "active").sort(byDeadline);
  const personal = active.filter(goal => goalBucket(goal) === "mine");
  const myGoals = personal.filter(goal => !goal.paused), heldGoals = personal.filter(goal => goal.paused);
  const serviceGoals = active.filter(goal => goalBucket(goal) === "service");
  const { handoffReady, reviewReady, myOpen, myPaused, myDone, serviceOpen, serviceDone, regularOpen, regularDone, agentWorking, reconciling } = taskGroups(tasks, goalMap);
  const isClosed = (task: QueueTask) => closedGoal(task, goalMap);
  const goalContext = (task: QueueTask) => {
    if (!task.spec.goalId) return null;
    const goal = goalMap.get(task.spec.goalId);
    const state = goal?.state ?? task.goalState;
    const label = state === "done" ? "Цель достигнута" : state === "cancelled" ? "Цель отменена" : "Цель";
    return <small className="goalMeta">{label} · {goal?.title ?? task.spec.goalId}</small>;
  };
  const history = (items: QueueTask[], label: string, bucket: Bucket) => items.length ? <details className="secretaryArchive">
    <summary>{label} ({items.length})</summary>
    <div className="secretaryArchiveList">{items.map(task => <details key={task.id} className="goalCardNew">
      <summary><strong>{task.title}</strong><span className="goalMeta">{taskStateText(task.state, task)} · {when(task.finishedAt ?? task.updatedAt)}{task.archivedAt ? " · в архиве" : ""}</span></summary>
      {goalContext(task)}
      <TaskEvidence task={task} /><TaskResultView task={task} />
      {isClosed(task) && needsOwnerReview(task, bucket) && opsStatus?.identity?.kind === "owner" ?
        <button type="button" className="secretaryButton" disabled={Boolean(taskBusy)} onClick={() => void reviewTask(task, "accept")}>Лично принять результат</button> : null}
      {!taskBusy && !isClosed(task) && canHandoff(task.state, task) ? <HandoffButton onClick={() => openHandoff(task)} /> : null}
    </details>)}</div>
  </details> : null;
  const ownerJobs = jobs.filter(job => OWNER_JOB.test(job.id)), serviceJobs = jobs.filter(job => !OWNER_JOB.test(job.id));
  const usage = usageByBucket(tasks, goalMap);
  const lastOf = (jobId: string) => tasks.filter(task => regularJobOf(task) === jobId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];

  const reviewTask = (task: QueueTask, decision: "accept" | "rework", move = false) => act("review:" + task.id, async () => {
    const reviewId = task.reviews?.at(-1)?.id;
    if (!reviewId) throw new Error("Нет версии проверки. Обнови карточку.");
    const note = (reviewNotes[task.id] ?? "").trim();
    if (decision === "rework" && !note) throw new Error("Напиши, что именно нужно доделать.");
    await call(apiBase, `/tasks/${encodeURIComponent(task.id)}/owner-review`, "POST", { reviewId, decision, note });
    setReviewNotes(current => { const next = { ...current }; delete next[task.id]; return next; });
    if (decision === "rework") openHandoff(task);
    if (move) { await call(apiBase, `/tasks/${encodeURIComponent(task.id)}/integrate`, "POST", {}); return `Принято: ${task.title}. Проверяю вместе с основной веткой и переношу.`; }
    return decision === "accept" ? `Принято: ${task.title}` : `Замечания сохранены в задаче «${task.title}». Выбери исполнителя для доработки.`;
  });
  const pendingOther = work.items.filter(item => item.state === "needs_owner");
  const extraQuestions = pendingOther.filter(item => !attentionRows.some(r =>
    ((item.taskId && r.id === "task:" + item.taskId) || (item.goalId && r.id === "goal:" + item.goalId))
    && (item.detail?.trim() === r.reason.trim() || item.title.trim() === r.reason.trim())));
  const offlineSources = Object.entries(work.sources).filter(([system, source]) => !source.ok && ASKING.has(system)).map(([, source]) => source);
  const quietSources = Object.entries(work.sources).filter(([system, source]) => (!source.ok && !ASKING.has(system)) || source.note).map(([, source]) => source);
  const joined = work.items.filter(item => item.task && item.state !== "needs_owner"), foreign = work.items.filter(item => !item.task && item.state !== "needs_owner");
  const boardComplete = board.state === "ready" && !loadIssues && tasks.length >= total;
  const launchRows = launchQueue(tasks);
  const queueComplete = board.state === "ready" && !loadIssues && (boardComplete || tasks.some(task => TERMINAL.has(task.state)));
  const canRank = queueComplete && opsStatus?.identity?.kind === "owner" && !taskBusy;
  const moveQueue = (id: string, delta: -1 | 1) => act("rank:" + id, async () => {
    const ids = canRank ? moveQueueRank(launchRows, id, delta) : undefined;
    if (!ids) throw new Error("Порядок недоступен: обнови очередь.");
    await call(apiBase, "/foreman/action", "POST", { action: "rank", ids, requestKey: "queue:" + crypto.randomUUID() });
    window.dispatchEvent(new Event("snarkroute:agent-ops-changed"));
    return "Приоритеты запуска сохранены.";
  });
  const completeAttention = boardComplete && !error && registry.state === "ready" && !offlineSources.length;
  const owner = opsStatus?.identity?.kind === "owner";
  const blockedTasks = tasks.filter(task => task.state === "blocked" && !isClosed(task) && !task.archivedAt);
  const toMove = [...myDone, ...serviceDone].filter(task => !task.archivedAt && task.state === "verified" && viewOf(task).status !== "done");
  const { main, decisions: asks } = boardSections([...handoffReady, ...myOpen, ...myPaused, ...agentWorking, ...reconciling, ...blockedTasks, ...toMove].filter(task => !isClosed(task) && !task.archivedAt), launchRows, reviewReady);
  const decisions = asks.length + reviewReady.length + extraQuestions.length + (secretaryPending ?? 0);
  const reliable = completeAttention && secretaryPending !== undefined;
  const knownDecisions = reliable ? String(decisions) : decisions ? "от " + decisions : "—";
  const answers4 = boardAnswers({ complete: boardComplete, main, queue: launchRows, decisions, firstDecision: (asks[0] ?? reviewReady[0])?.title ?? extraQuestions[0]?.title });
  const [armedRestart, setArmedRestart] = useState(false);
  /** One button per task; which one it is was decided by the server together with the reason. */
  const doAction = (task: QueueTask) => {
    const kind = viewOf(task).action.kind, path = `/tasks/${encodeURIComponent(task.id)}`;
    if (kind === "dispatch") return openHandoff(task);
    if (kind === "answer" || kind === "journal") { window.location.href = taskUrl(task.id); return; }
    const busyNow = main.filter(item => viewOf(item).status === "running");
    if (kind === "restart" && busyNow.length && !armedRestart) { setArmedRestart(true); setError(`Сейчас выполняется: ${busyNow[0]!.title}. Перезапуск прервёт работу. Нажми ещё раз, если всё равно нужно.`); return; }
    void act(task.id, async () => {
      if (kind === "recheck" || kind === "allow_network") { await call(apiBase, path + "/recheck", "POST", { allowNetwork: kind === "allow_network" }); return "Проверяю сохранённый результат. Исполнитель не запускается."; }
      if (kind === "accept") { await call(apiBase, path + "/resolve", "POST", { action: "mark_verified", note: "Владелец принял без живой проверки; посмотрит в Мастерской сам" }); return "Принято. Если изменения ещё в отдельной копии, появится кнопка переноса."; }
      if (kind === "resume") { await call(apiBase, path + "/resume", "POST", {}); return `Продолжаю: ${task.title}`; }
      if (kind === "integrate") { await call(apiBase, path + "/integrate", "POST", {}); return "Проверяю вместе с основной веткой и переношу."; }
      if (kind === "restart") { setArmedRestart(false); await call(apiBase, "/restart", "POST", { service: "snarkroute", reason: `Владелец: запустить перенесённый результат ${task.id}` }); return "SnarkRoute перезапускается. Страница обновится сама."; }
      return "";
    });
  };
  const pause = (task: QueueTask) => act(task.id, async () => { await call(apiBase, `/tasks/${encodeURIComponent(task.id)}/pause`, "POST", {}); return `На паузе: ${task.title}`; });
  const card = (task: QueueTask) => <TaskLine key={task.id} task={task} busy={taskBusy} owner={owner} onAction={() => doAction(task)} onStop={() => void stop(task)} onHandoff={() => openHandoff(task)} />;
  const show = (id: string) => document.getElementById(id)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  return <section ref={pageRef} className="secretaryWorkspace goalsPanel tasksPage">
    <header className="secretaryHeader">
      <div><h2>Задачи</h2></div>
      <div className="queueHeaderActions"><button type="button" className="secretaryButton" onClick={() => void refresh()} disabled={Boolean(busy)}><RefreshCw /> Обновить</button></div>
    </header>
    <section className="actionBrief" aria-label="Что происходит" aria-live="polite">
      <div><small>Что выполняется</small><strong>{answers4.running}</strong></div>
      <div><small>Что следующим</small><strong>{answers4.next}</strong></div>
      <div><small>Что мешает</small><strong>{answers4.blocking}</strong></div>
      <div data-owner={decisions > 0}><small>Что требуется от тебя</small><strong>{answers4.owner}</strong>{decisions ? <button type="button" className="linkButton" onClick={() => show("tasks-mine")}>Показать</button> : null}</div>
    </section>
    {error ? <div className="errorBanner" role="alert">{error}</div> : null}
    <FeedNotice label="Цели и поручения" data={board} />
    {loadIssues ? <div className="errorBanner" role="alert">
      {loadIssues.directory ? "При запуске не удалось прочитать каталог задач." :
        <>При запуске пропущено записей задач — {loadIssues.invalid + loadIssues.unreadable}.
          {loadIssues.invalid ? ` Ошибок формата — ${loadIssues.invalid}.` : ""}
          {loadIssues.unreadable ? ` Ошибок чтения — ${loadIssues.unreadable}.` : ""}</>}
      {" "}Список и расход могут быть неполными. Перед повторной постановкой проверь историю.
    </div> : null}
    {tasks.length < total ? <div className="secretaryContext" role="status">
      Показано {tasks.length} из {total} поручений. Счётчики и расход рассчитаны по загруженным данным.{" "}
      <button type="button" className="linkButton" disabled={board.state !== "ready"} onClick={() => setRange({ scope, pages: pages + 1, previous: view })}>Загрузить ещё</button>
    </div> : null}
    {notice ? <div className="successBanner" role="status">{notice}</div> : null}

    {handoffTask && board.state === "ready" && taskMap.has(handoffTask.id) ? <TaskHandoffDialog key={handoffTask.id} task={handoffTask} request={handoffRequest} owner={opsStatus?.identity?.kind === "owner"} onChanged={handoffChanged} onClose={() => setHandoffTask(undefined)}
      onQueued={text => { setHandoffTask(undefined); setError(""); setNotice(`${handoffTask.title}. ${text}`); }} /> : null}

    {/* 22.12.2026, owner: one main list, the queue and his own decisions; the rest is secondary and folded. */}
    <div className="taskColumns">
    <section className="taskBlock" aria-labelledby="tasks-working">
      <h3 id="tasks-working">Задачи <small>{boardComplete ? main.length : "—"}</small></h3>
      {main.map(card)}
      {boardComplete && !error && !main.length ? <p className="secretaryContext">Открытых задач вне очереди нет.</p> : null}
      {myGoals.length || heldGoals.length ? <h4>Цели ({myGoals.length + heldGoals.length})</h4> : null}
      {[...myGoals, ...heldGoals].map(goal => <GoalRow key={goal.id} goal={goal} tasks={taskMap} busy={taskBusy} onClose={state => void close(goal, state)} onHandoff={openHandoff} />)}
      <details className="secretaryArchive goalNew"><summary>Поставить цель</summary>
        <form className="secretaryForm goalForm" onSubmit={event => { event.preventDefault(); void create(); }}>
          <input placeholder="Что должно получиться" value={title} maxLength={200} onChange={event => setTitle(event.target.value)} disabled={Boolean(busy)} />
          <textarea placeholder="Подробности и «Критерий: …» (необязательно)" value={description} rows={2} onChange={event => setDescription(event.target.value)} disabled={Boolean(busy)} />
          <button type="submit" className="secretaryButton primary" disabled={Boolean(busy) || !title.trim()}>{busy === "create" ? <LoaderCircle className="spin" /> : <Plus />} Поставить цель</button>
        </form></details>
      {history(myDone, "Завершённые", "mine")}
    </section>

    <div className="taskSide">
    <section className="taskBlock" aria-labelledby="tasks-mine">
      <h3 id="tasks-mine">Требуется от тебя <small>{knownDecisions}</small></h3>
      <FeedNotice label="Внешний реестр задач" data={registry} />
      {offlineSources.length>0 && <p className="secretaryContext">Часть внешних вопросов может отсутствовать. Список задач загружается отдельно.</p>}
      {offlineSources.map(source => <details key={source.label} role="status">
        <summary>{source.label} · {source.lastSuccessAt ? "данные могут быть устаревшими" : "данные получены не полностью"}</summary>
        {source.lastSuccessAt ? <p>Последнее полное обновление {new Date(source.lastSuccessAt).toLocaleString("ru-RU")}</p> : null}
        {source.error ? <p>{source.error}</p> : null}
      </details>)}
      {asks.map(card)}
      {reviewReady.length ? <details className="secretaryArchive" open={reviewReady.length < 4 && !asks.length}><summary>Проверено, ждёт твоей оценки ({reviewReady.length})</summary>{reviewReady.map(task => <OwnerReviewCard key={task.id + ":" + task.reviews?.at(-1)?.id} task={task} note={reviewNotes[task.id] ?? ""} onNote={note => setReviewNotes(current => ({...current, [task.id]: note}))} busy={Boolean(taskBusy)} owner={opsStatus?.identity?.kind === "owner"} onDecision={(decision, move) => void reviewTask(task, decision, move)} />)}</details> : null}
      {onOpenSecretary && secretaryPending !== 0 && <button type="button" className="secretaryButton primary" onClick={onOpenSecretary}>Вопросы и разрешения Секретаря ({secretaryPending ?? "—"})</button>}

      {work.items.filter(item => item.state === "needs_owner").map(item => <article key={item.system+"/"+item.externalId} className="secretaryQuestion">
        <strong>{work.sources[item.system]?.label ?? item.system}: {item.title}</strong><p className="secretaryContext">{item.detail}</p>
        {item.taskId && taskMap.has(item.taskId) ? <a className="linkButton" href={taskUrl(item.taskId)}>К поручению</a> : null}
        {item.system === "tove" && item.externalId.startsWith("obstacle:") ? <form className="secretaryForm obstacleAnswer" onSubmit={event => { event.preventDefault(); void answer(item, false); }}><input placeholder="Ответ Шорьку" value={answers[item.externalId] ?? ""} maxLength={2000} disabled={workBusy(item)} onChange={event => setAnswers(current => ({ ...current, [item.externalId]: event.target.value }))} /><button type="submit" className="secretaryButton primary" disabled={workBusy(item) || !(answers[item.externalId] ?? "").trim()}>Ответить</button><button type="button" className="secretaryButton" disabled={workBusy(item)} onClick={() => void answer(item, true)}>Снять</button></form> : item.url ? <a className="linkButton" href={item.url}>Ответить</a> : <p className="secretaryContext">Подробности в разделе «Секретарь» или у соответствующего агента.</p>}
      </article>)}
      {completeAttention && !error && secretaryPending === 0 && !decisions && !pendingOther.length ? <p className="secretaryContext">Решений не ждёт ничего.</p> : null}
    </section>

    <section className="taskBlock launchQueue" aria-labelledby="tasks-queue">
      <h3 id="tasks-queue">Очередь <small>{queueComplete ? launchRows.length : "данные неполные"}</small></h3>
      {launchRows.map((task, index) => { const view = viewOf(task), last = task.handoff?.dispatches?.at(-1); return <article key={task.id} className="launchQueueRow">
        <div><strong>{index + 1}. {task.title}</strong>
          <small>{last?.executor ? modelLabel(last.executor, last.model) : who(task.agentId)}{task.nextAttemptAt ? ` · проверю ${when(task.nextAttemptAt)}` : ""}</small>
          <p>{view.reason}</p><a href={taskUrl(task.id)}>Подробности</a></div>
        <div className="queueRankActions"><button type="button" className="secretaryButton" aria-label={`Выше: ${task.title}`} disabled={!canRank || !moveQueueRank(launchRows, task.id, -1)} onClick={() => void moveQueue(task.id, -1)}>↑</button>
          <button type="button" className="secretaryButton" aria-label={`Ниже: ${task.title}`} disabled={!canRank || !moveQueueRank(launchRows, task.id, 1)} onClick={() => void moveQueue(task.id, 1)}>↓</button>
          <button type="button" className="secretaryButton" aria-label={`Пауза: ${task.title}`} disabled={!owner || Boolean(taskBusy)} onClick={() => void pause(task)}>Пауза</button>
          <button type="button" className="secretaryButton" aria-label={`Отменить: ${task.title}`} disabled={!owner || Boolean(taskBusy)} onClick={() => void stop(task)}><X /></button></div>
      </article>; })}
      {queueComplete && !launchRows.length ? <p className="secretaryContext">Очередь пуста.</p> : null}
      {launchRows.length ? <p className="secretaryContext">Запуск сверху вниз. Если первой что-то мешает, система берёт следующую независимую. <a href="/agent-ops">Лимиты и ресурсы</a></p> : null}
    </section>
    </div>
    </div>

    <div className="taskSecondary">
    <details className="secondaryBlock"><summary id="tasks-regular">Регулярное · {schedules.state === "ready" ? ownerJobs.length : "—"}</summary>
      <FeedNotice label="Расписание" data={schedules} />
      {ownerJobs.length ? <div className="jobTable">{ownerJobs.map(job => <JobLine key={job.id} job={job} last={lastOf(job.id)} />)}</div> : schedules.state === "ready" ? <p className="secretaryContext">Нет личных заданий по расписанию.</p> : null}
      {regularOpen.map(task => card(task))}
      {history(regularDone, "Прошлые поручения", "regular")}
    </details>

    <details className="secondaryBlock"><summary id="tasks-usage">Расход за 7 дней</summary>
      {view && usage.map(row => <article key={row.bucket} className={`usageCard usage-${row.bucket}`}>
        <strong>{BUCKET[row.bucket]} <small>· задач {row.tasks}</small></strong>
        <span className="usageNumbers"><span><b>{row.subscription}</b> умных попыток</span><span><b>{row.cheap}</b> бесплатных и локальных</span><span><b>{row.reviews}</b> проверок умной моделью</span></span>
        <span className="chips">{row.models.slice(0, 4).map(chip => <Chip key={chip.label} {...chip} />)}</span>
      </article>)}
    </details>

    <details className="secondaryBlock"><summary id="tasks-service">Служебное · {boardComplete ? `${serviceGoals.length} целей, ${serviceOpen.length} задач агентов` : "—"}</summary>
      {serviceGoals.map(goal => <GoalRow key={goal.id} goal={goal} tasks={taskMap} busy={taskBusy} onClose={state => void close(goal, state)} onHandoff={openHandoff} service />)}
      {serviceOpen.map(task => card(task))}
      {history(serviceDone, "Завершённые поручения агентов", "service")}
      <details className="secretaryArchive"><summary>Служебные такты ({schedules.state === "ready" ? serviceJobs.length : "—"})</summary><div className="jobTable">{serviceJobs.map(job => <JobLine key={job.id} job={job} last={lastOf(job.id)} />)}</div></details>
      {quietSources.map(source => <p key={source.label} className="secretaryContext">{source.label}: {source.note ?? `не прочитан · ${source.error ?? "нет данных"}`}</p>)}
      {joined.length ? <details className="secretaryArchive"><summary>Те же поручения в других программах ({joined.length})</summary>
        <div className="secretaryArchiveList">{joined.map(item => <div key={`${item.system}/${item.externalId}`} className="goalStage"><span className="goalStageState">{work.sources[item.system]?.label ?? item.system}</span>
          <span className="goalStageTitle"><a href={taskUrl(item.task!.id)}>{item.task!.title}</a> · {STATE[item.task!.state] ?? item.task!.state}{item.progress ? ` · там: ${item.progress}` : ""}</span></div>)}</div></details> : null}
      {foreign.length ? <details className="secretaryArchive"><summary>Работа других программ ({foreign.length})</summary>
        <div className="secretaryArchiveList">{foreign.map(item => <div key={`${item.system}/${item.externalId}`} className={`goalStage state-${item.state === "needs_owner" ? "blocked" : item.state}`}>
          <span className="goalStageState">{PROJECTED[item.state] ?? item.state}</span>
          <span className="goalStageTitle">{work.sources[item.system]?.label ?? item.system}: {item.title}{item.progress ? ` · ${item.progress}` : ""}</span>
          {item.detail ? <small>{item.detail}</small> : null}
          {item.url && !item.taskId ? <a className="linkButton" href={item.url} {...(/^https?:/.test(item.url) ? { target: "_blank", rel: "noreferrer" } : {})}>Открыть в программе</a> : null}
          {item.system === "tove" && item.externalId.startsWith("obstacle:") ? <form className="secretaryForm obstacleAnswer" onSubmit={event => { event.preventDefault(); void answer(item, false); }}>
            <input placeholder="Ответ Шорьку" value={answers[item.externalId] ?? ""} maxLength={2000} disabled={workBusy(item)} onChange={event => setAnswers(current => ({ ...current, [item.externalId]: event.target.value }))} />
            <button type="submit" className="secretaryButton primary" disabled={workBusy(item) || !(answers[item.externalId] ?? "").trim()}>Ответить</button>
            <button type="button" className="secretaryButton" disabled={workBusy(item)} onClick={() => void answer(item, true)}>Снять</button>
          </form> : null}
        </div>)}</div></details> : null}
      {work.coverage?.length ? <details className="secretaryArchive"><summary>Что из программ сюда попадает{work.coverage.some(item => item.coverage === "separate") ? ` (отдельно ведут работу: ${work.coverage.filter(item => item.coverage === "separate").length})` : ""}</summary>
        <div className="secretaryArchiveList">{(["separate", "partial"] as const).map(kind => work.coverage!.filter(item => item.coverage === kind).map(item => <div key={item.id} className="goalStage"><span className="goalStageState">{kind === "separate" ? "отдельно" : "частично"}</span><span className="goalStageTitle">{item.label}: {item.note}</span></div>))}</div></details> : null}
      <FeedNotice label="Отчёты Секретаря" data={secretary} />
      {reports.length ? <details className="secretaryArchive"><summary>Отчёты Секретаря ({reports.length})</summary>
        <div className="secretaryArchiveList">{reports.slice(0, 30).map(report => <div key={report.id} className={`goalStage report-${report.kind}`}><span className="goalStageState">{when(report.at)}</span><span className="goalStageTitle">{report.text}</span></div>)}</div></details> : null}
      {(goals ?? []).some(goal => goal.state !== "active") ? <details className="secretaryArchive"><summary>Закрытые цели ({(goals ?? []).filter(goal => goal.state !== "active").length})</summary>
        <div className="secretaryArchiveList">{(goals ?? []).filter(goal => goal.state !== "active").map(goal => <div key={goal.id} className="goalStage state-cancelled"><span className="goalStageState">{goal.state === "done" ? "достигнута" : "отменена"}</span><span className="goalStageTitle">{goal.title}</span><small>{originText(goal)}{goal.note ? ` · ${goal.note}` : ""}</small></div>)}</div></details> : null}
      <Folded summary="Бот Секретаря в Telegram"><SecretaryBotPanel apiBase={apiBase} /></Folded>
    </details>
    </div>
  </section>;
}

const BUCKET: Record<Bucket, string> = { mine: "Твоё", regular: "Регулярное", service: "Служебное" };
const originText = (goal: Goal) => `поставил${goalBucket(goal) === "mine" ? " ты" : ""} ${SOURCE[goal.source] ?? goal.source}${goalBucket(goal) === "mine" ? "" : ` (${who(goal.createdBy)})`} · ${new Date(goal.createdAt).toLocaleDateString("ru-RU")}`;

function Chip({ label, count, ok, subscription }: { label: string; count: number; ok: number; subscription: boolean }) {
  return <span className={`chip${subscription ? " sub" : ""}${ok === 0 ? " bad" : ""}`} title={`${count} попыток, удачных ${ok}`}>{label}{count > 1 ? ` ×${count}` : ""}</span>;
}
function Models({ task }: { task?: QueueTask }) {
  if (!task) return null;
  const chips = attemptChips(task.attempts), reviewers = reviewerLabels(task.reviews);
  if (!chips.length && !reviewers.length) return <span className="chips muted">моделей ещё не было</span>;
  return <span className="chips">{chips.map(chip => <Chip key={chip.label} {...chip} />)}{reviewers.length ? <span className="chipNote">проверял: {reviewers.join(", ")}</span> : null}</span>;
}

/** A goal: what, where it came from, what is still missing, its steps with the models that worked on them. */
function GoalRow({ goal, tasks, busy, onClose, service, onHandoff }: { goal: Goal; tasks: Map<string, QueueTask>; busy: string; onClose: (state: "done" | "cancelled") => void; service?: boolean; onHandoff: (task: { id: string; title: string }) => void }) {
  const ask = goal.ownerQuestion, { progress } = goal, { criterion, details } = splitGoalText(goal.description), due = deadlineText(goal.deadline);
  return <details className={`goalCardNew ${progress.status}`} open={Boolean(ask) || undefined}>
    <summary>
      <span className="goalTitleLine"><strong>{goal.title}</strong>{ask ? <span className="goalNeedsOwner">нужен ты: {OWNER_REASON[ask.reason] ?? ask.reason}</span> : null}</span>
      <span className="goalMeta">{originText(goal)}{due ? <> · <span className={due.late ? "goalLate" : undefined}>срок {due.date}, {due.left}</span></> : null}</span>
      {goal.paused ? <span className="goalMeta">На паузе{goal.paused.note ? " · " + goal.paused.note : ""}. Новые этапы автоматически не ставятся.</span> : null}
      <span className="goalMeta">{goalStateText(goal)}</span>
      {service ? <span className="goalMeta">служебная: поставил агент, а не ты</span> : null}
    </summary>
    <div className="goalRowBody">
      {ask ? <p className="goalAsk"><strong>Ждёт твоего ответа у Секретаря</strong> · {ask.text}</p> : null}
      {criterion ? <p className="secretaryContext"><strong>Зачтётся, когда:</strong> {criterion}</p> : null}
      {details ? <p className="secretaryContext goalDetails">{details}</p> : null}
      {goal.stages.length ? <div className="goalStages">{goal.stages.map(stage => <div key={stage.id} className={`goalStage state-${stage.state}`}>
        <span className="goalStageState">{taskStateText(stage.state, tasks.get(stage.id))}</span>
        <span className="goalStageTitle" title={stage.id}>{stage.title}</span>
        <small>{who(stage.agentId)} · <Models task={tasks.get(stage.id)} /></small>
        {tasks.get(stage.id) ? <TaskEvidence task={tasks.get(stage.id)!} /> : <a className="linkButton" href={taskUrl(stage.id)}>Открыть этап</a>}
        {!busy && tasks.has(stage.id) && canHandoff(stage.state, tasks.get(stage.id)) ? <HandoffButton onClick={() => onHandoff(stage)} /> : null}
      </div>)}</div> : <p className="secretaryContext">Шагов ещё не было.</p>}
      <div className="secretaryForm">
        <button type="button" className="secretaryButton" disabled={Boolean(busy) || progress.active > 0} title={progress.active ? "Есть незавершённые этапы" : undefined} onClick={() => onClose("done")}><CheckCircle2 /> Достигнута</button>
        <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => onClose("cancelled")}><X /> Отменить</button>
      </div>
    </div>
  </details>;
}

function TaskEvidence({ task, brief }: { task: QueueTask; brief?: boolean }) {
  const view = viewOf(task), last = task.attempts?.at(-1), chosen = task.handoff?.dispatches?.at(-1), files = task.result?.changedFiles?.length ?? 0;
  const actor = workerLabel(last, chosen);
  return <div className="taskGuide" data-status={view.status}>
    <strong>{STATUS_ICON[view.status]} {view.label}{view.stage && view.stage !== view.label ? ` · ${view.stage}` : ""}</strong>
    <div>{view.reason}</div>
    {brief ? null : <div className="taskNext">{view.automatic ? "Система продолжит сама. " : ""}{view.next}</div>}
    <small>{[actor, view.startedAt ? `начато ${when(view.startedAt)}` : "", `обновлено ${when(task.updatedAt)}`, files ? `файлов изменено: ${files}` : ""].filter(Boolean).join(" · ")}</small>
    <a href={taskUrl(task.id)}>{task.result ? "Результат и журнал" : "Карточка и журнал"}</a>
    <details><summary>Технические подробности</summary><TaskTechnical task={task} /></details>
  </div>;
}
function TaskTechnical({ task }: { task: QueueTask }) {
  return <div className="taskEvidence">
    {task.source ? <small>{task.source}</small> : null}
    {task.clientBound ? <span>Продолжение только в исходном чате.</span> : null}
    {task.handoffStatus?.code === "sending" ? <span>Исполнитель ещё не подтвердил приём.</span>
      : task.reason && !TERMINAL.has(task.state) ? <span>{task.reason}</span> : null}
    <ProgressNote task={task} when={when} />
    {task.reviewRetryAt ? <small>Следующая проверка доступности модели · {when(task.reviewRetryAt)}</small> : null}
    {task.nextStep && task.state !== "verified" ? <details><summary>Следующий шаг</summary>{task.nextStep}</details> : null}
    <a href={taskUrl(task.id)}>Карточка и журнал</a>
    <TaskLinks relations={task.relations} parentId={task.chain?.parentTaskId} labels={STATE} />
  </div>;
}

/** One task: its answer first, one button for what is really possible now, everything else folded. */
function TaskLine({ task, busy, owner, onAction, onStop, onHandoff }: { task: QueueTask; busy: string; owner: boolean; onAction: () => void; onStop: () => void; onHandoff: () => void }) {
  const { action, status } = viewOf(task), open = !["done", "cancelled"].includes(status);
  return <div className={`goalStage taskLine state-${task.state}`} data-status={status}>
    <span className="goalStageTitle" title={task.id}>{task.title}</span>
    <TaskEvidence task={task} />
    <div className="taskActions">
      {action.kind !== "none" ? <button type="button" className="secretaryButton primary" disabled={Boolean(busy) || !owner} onClick={onAction}>{action.label}</button> : null}
      {action.kind !== "dispatch" && canHandoff(task.state, task) ? <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={onHandoff}>Исполнитель и модель</button> : null}
      {open && !["verified", "failed"].includes(task.state) ? <button type="button" className="linkButton" disabled={Boolean(busy) || !owner} onClick={onStop}>Отменить</button> : null}
    </div>
    <details><summary>Кто работал</summary>{who(task.agentId)} <Models task={task} /></details>
  </div>;
}

/** A regular job: when it last ran and how, when next, and what its last task did with which models. */
function JobLine({ job, last }: { job: Job; last?: QueueTask }) {
  const failed = job.lastOk === false || Boolean(last && last.state === "failed");
  return <div className={`jobLine${failed ? " jobFailed" : ""}`}>
    <span className="jobTitle"><strong>{job.title}</strong><small>{job.cadence}</small></span>
    <span><small>последний раз</small>{when(job.lastFinishedAt)} · {job.running ? "идёт" : job.lastSkipped ? `пропуск: ${job.lastSkipped}` : job.lastOk === false ? "ошибка" : job.lastOk ? "ок" : "не запускался"}</span>
    {job.lastOk === false && job.lastError ? <span className="jobError">{job.lastError}</span> : null}
    <span><small>следующий</small>{when(job.nextDueAt)}</span>
    {last ? <span className="jobLast"><small>последняя задача · {taskStateText(last.state, last)}</small><Models task={last} /></span> : <span />}
    {last ? <a href={taskUrl(last.id)}>Последнее поручение</a> : null}
  </div>;
}

/** Reuse the authenticated D-28 panel directly on the owner's Tasks page. */
function canHandoff(state: string, task?: QueueTask) {
  return task?.handoff?.dispatches?.at(-1)?.state !== "scheduled" && !task?.clientBound && !(task && dispatchNeedsReconciliation(task)) && !["verified", "cancelled", "unknown_outcome", "running", "awaiting_verification"].includes(state)
    && !["sending", "accepted", "running"].includes(task?.handoffStatus?.code ?? "");
}
function taskStateText(state: string, task?: QueueTask) {
  if (task && ownerAccepted(task)) return "Принято тобой";
  if (state === "verified") return "Проверено";
  return (task && manualStatus(task)) ?? STATE[state] ?? state;
}
function HandoffButton({ onClick }: { onClick: () => void }) {
  return <button type="button" className="secretaryButton primary taskHandoffButton" onClick={onClick}>Исполнитель и модель</button>;
}
function TaskHandoffDialog({ task, request, owner, onChanged, onClose, onQueued }: { task: { id: string; title: string }; request: <T>(path: string, init?: RequestInit) => Promise<T>; owner: boolean; onChanged: () => void; onClose: () => void; onQueued: (notice: string) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [loginError, setLoginError] = useState("");
  useEffect(() => { const dialog = ref.current; if (dialog && !dialog.open) dialog.showModal(); }, []);
  return <dialog ref={ref} className="taskHandoffDialog" aria-labelledby="task-handoff-title" onClose={onClose}>
    <header className="taskHandoffHeader"><div><small>Исполнитель, модель и проверка</small><h2 id="task-handoff-title">{task.title}</h2></div><button type="button" className="secretaryButton" onClick={() => ref.current?.close()} aria-label="Закрыть"><X /></button></header>
    {!owner ? <div className="opsActions"><button type="button" className="secretaryButton" onClick={() => { setLoginError(""); void requestOwnerLogin().catch(e => setLoginError(humanError(e))); }}>Войти как владелец</button>{loginError ? <p role="alert">{loginError}</p> : null}</div> : null}
    <AdvancedDispatchPanel taskId={task.id} request={request} owner={owner} onChanged={onChanged} onQueued={onQueued} />
  </dialog>;
}

/** Informational mail stays in the Secretary, not in the action queue. */
export function OwnerMailPanel({ apiBase }: { apiBase: string }) {
  const [open,setOpen] = useState(false);
  const [letters,setLetters] = useState<Letter[]>([]);
  const [error,setError] = useState("");
  const [busy,setBusy] = useState("");
  const load = useCallback(async () => {
    try { const data = await call<{letters: Letter[]}>(apiBase,"/mail?unacknowledged=1"); setLetters(data.letters);setError(""); }
    catch (e) { setError(humanError(e)); }
  },[apiBase]);
  useEffect(() => { if(open) void load(); },[open,load]);
  return <details className="secretaryWorkspace secretaryArchive" open={open} onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>Письма и уведомления (справочно)</summary>
    {open ? <><button type="button" className="secretaryButton" onClick={()=>void load()}>Обновить</button>{error?<p role="alert">{error}</p>:null}
    {letters.map(letter=><article key={letter.id} className="secretaryQuestion"><div className="secretaryMeta"><strong>{letter.subject}</strong><span>{who(letter.from)} · {when(letter.at)}</span></div><p className="secretaryContext">{letter.body}</p><button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={()=>{setBusy(letter.id);void call(apiBase,`/mail/${letter.id}/ack`,"POST",{}).then(load).catch(e=>setError(humanError(e))).finally(()=>setBusy(""));}}>Прочитано</button></article>)}</>:null}
  </details>;
}

function TaskResultView({ task }: { task: QueueTask }) {
  const result = task.result;
  return <div className="ownerResult">
    <p className="secretaryContext">{task.reason}</p>
    {task.reviews?.at(-1)?.reason && task.reviews.at(-1)?.reason !== task.reason ? <p className="secretaryContext">Приёмщик · {task.reviews.at(-1)?.reason}</p> : null}
    <p className="ownerResultText">{result?.summary || "Исполнитель не оставил текстового отчёта."}</p>
    {task.workdir ? <p className="secretaryContext">Рабочая папка: <code>{task.workdir}</code> <button type="button" className="linkButton" onClick={() => void navigator.clipboard.writeText(task.workdir!).catch(() => undefined)}>Копировать путь</button></p> : null}
    {result?.branch ? <p className="secretaryContext">Ветка: {result.branch}</p> : null}
    {result?.changedFiles?.length ? <details><summary>Файлы ({result.changedFiles.length})</summary><ul>{result.changedFiles.map((file, index) => <li key={index}><code>{file}</code></li>)}</ul></details> : null}
    {result?.checks?.length ? <details><summary>Проверки ({result.checks.length})</summary>{result.checks.map((check,index) => <p key={index} className="secretaryContext">{check.ok ? "✓" : "✗"} {check.check.path ?? check.check.command ?? check.check.url ?? check.check.type}: {check.detail}</p>)}</details> : null}
    {task.ownerReviewHistory?.length ? <details><summary>История личной приёмки</summary>{task.ownerReviewHistory.map((item,index) => <p key={index} className="secretaryContext">{when(item.at)} · {item.decision === "accept" ? "Принято" : "На доработку"}{item.note ? ": " + item.note : ""}</p>)}</details> : null}
  </div>;
}
function OwnerReviewCard({task,note,onNote,busy,owner,onDecision}:{task:QueueTask;note:string;onNote:(note:string)=>void;busy:boolean;owner:boolean;onDecision:(decision:"accept"|"rework",move?:boolean)=>void}) {
  const move = viewOf(task).action.kind === "integrate";
  return <article className="secretaryQuestion ownerReviewCard">
    <strong>{task.title}</strong>
    <small className="ownerReviewStatus">Приёмщик проверил результат. Последнее слово за тобой.</small>
    <TaskEvidence task={task} brief />
    <details><summary>Посмотреть результат</summary><TaskResultView task={task}/></details>
    <textarea aria-label={"Замечания: "+task.title} placeholder="Что исправить или доделать…" rows={3} maxLength={6000} value={note} onChange={e=>onNote(e.target.value)} disabled={busy || !owner}/>
    <div className="secretaryForm"><button type="button" className="secretaryButton primary" disabled={busy || !owner} onClick={()=>onDecision("accept", move)}>{move ? "Принять и перенести в Мастерскую" : "Принять"}</button><button type="button" className="secretaryButton" disabled={busy || !owner || !note.trim()} onClick={()=>onDecision("rework")}>На доработку</button></div>
    {!owner ? <button type="button" className="secretaryButton" onClick={()=>void requestOwnerLogin()}>Войти как владелец</button> : null}
  </article>;
}
