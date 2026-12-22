import { humanError } from "./workshopResource";
import { TodayAttention } from "./AttentionBoard";
import type { AttentionRow, AttentionView } from "./attention";
import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { AgentOpsStatus } from "./AgentOpsPanel";
import { workshopRequest, useOwnerSession } from "./ownerSession";
import { useWorkshopResource } from "./workshopActivity";
import { ProjectContext } from "./ProjectContext";
import { mergePrompt } from "./commandIntent";
import { MediaPreview, TaskAttachments } from "./TaskAttachments";
import { remember, forget, uploads, validLinks, type DraftFile } from "./draftFiles";
import { detachProject, projectPayload, type ProjectLink } from "./projectLinks";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import type { DataSnapshot } from "./workshopResource";
import { STATUS_ICON, type TaskView } from "./taskGuide";
import { progressText } from "./tasksModel";
import { frequentApps, readShortcuts, SHORTCUTS_EVENT } from "./shortcuts";
import { readSentOrders, rememberOrder } from "./sentOrders";
import { readStartSection, saveStartSection } from "./startSection";
import { moveTodayBlock, readTodayLayout, visibleTodayBlocks, type TodayBlockId } from "./todayLayout";

const draftKey = "snarkroute.workshop.draft";
const todayLayoutKey = "snarkroute.workshop.today-layout";

const blockTitles: Record<TodayBlockId, string> = {
  compose: "Новое поручение",
  attention: "Требуется моё участие",
  active: "В работе",
  results: "Последние результаты",
  shortcuts: "Быстрый доступ",
};

function storedTodayLayout() {
  try { return readTodayLayout(localStorage.getItem(todayLayoutKey)); }
  catch { return readTodayLayout(null); }
}
type Priority = "low" | "normal" | "high" | "urgent";
type Kind = "text" | "analysis" | "code_edit" | "code_review";
type Draft = ProjectLink & {
  text: string; key: string; files?: DraftFile[]; links?: string;
  deadline?: string; format?: string; review?: string;
  runWhen?: "computer_free"; kind?: Kind; priority?: Priority; expectedResult?: string; criteria?: string;
};
type Preset = ProjectLink & { text?: string; runWhen?: "computer_free" };
function readDraft(): Draft {
  try {
    const saved = JSON.parse(localStorage.getItem(draftKey) ?? "null") as Draft | null;
    if (saved && typeof saved.text === "string" && typeof saved.key === "string") return saved;
  } catch { /* unavailable or old browser state */ }
  return { text: "", key: crypto.randomUUID() };
}

const seenResultsKey = "snarkroute.workshop.results-seen";

function readSeenResults(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(seenResultsKey) ?? "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
}

function ResultMedia({ apiBase, taskId, names }: { apiBase: string; taskId: string; names: string[] }) {
  const [picked, setPicked] = useState<number[]>([]);
  const { hasToken } = useOwnerSession();
  const supported = names.map((name, i) => ({ name, i })).filter(file => /\.(png|jpe?g|gif|webp|mp4|webm|mp3|wav|ogg)$/i.test(file.name));
  if (!hasToken || !supported.length) return null;
  // Up to three side by side: that is how variants are compared.
  const toggle = (i: number) => setPicked(old => old.includes(i) ? old.filter(item => item !== i) : [...old, i].slice(-3));
  return <div className="taskResultMedia">
    <small>Файлы результата · до 16 МиБ. Нажми два или три, чтобы сравнить рядом.</small>
    {supported.map(({ name, i }) => <button type="button" className="secretaryButton" key={i} aria-pressed={picked.includes(i)} onClick={() => toggle(i)}>{name}</button>)}
    {picked.length > 0 && <div className="taskResultCompare" data-count={picked.length}>{picked.map(i => <figure key={i}><ResultMediaItem apiBase={apiBase} taskId={taskId} index={i} name={names[i]!} /><figcaption>{names[i]}</figcaption></figure>)}</div>}
  </div>;
}

function ResultMediaItem({ apiBase, taskId, index, name }: { apiBase: string; taskId: string; index: number; name: string }) {
  const { hasToken, revision } = useOwnerSession();
  const path = "/api/agent-ops/tasks/" + encodeURIComponent(taskId) + "/media-result?index=" + index;
  // Do not keep multi-megabyte media in the polling cache after a card is closed.
  const [media, setMedia] = useState<{ key: string; src?: string; error?: string }>();
  const key = path + "@" + revision;
  useEffect(() => {
    if (!hasToken) { setMedia(undefined); return; }
    const controller = new AbortController();
    setMedia(undefined);
    void workshopRequest<{ data: string; mime: string }>(apiBase, path, { signal: controller.signal }, true, 30000)
      .then(reply => {
        if (!controller.signal.aborted) setMedia({ key, src: "data:" + reply.mime + ";base64," + reply.data });
      }).catch(error => {
        if (!controller.signal.aborted) setMedia({ key, error: humanError(error, "Предпросмотр недоступен.") });
      });
    return () => controller.abort();
  }, [apiBase, hasToken, index, key, path]);
  if (media?.key !== key) return <small role="status">Загружаю предпросмотр…</small>;
  return media.error ? <small role="alert">{media.error}</small> : media.src ? <MediaPreview name={name} src={media.src} /> : null;
}

type Changes = { files: Array<{ path: string; text?: string; truncated?: boolean; hidden?: string }>; total: number; note?: string };
function ResultChanges({ apiBase, taskId }: { apiBase: string; taskId: string }) {
  const [open, setOpen] = useState(false);
  const { revision, hasToken } = useOwnerSession();
  const path = "/api/agent-ops/tasks/" + encodeURIComponent(taskId) + "/changes";
  const data = useWorkshopResource(apiBase + path + "@" + revision, signal => workshopRequest<Changes>(apiBase, path, { signal }, true, 30_000), { enabled: open && hasToken, interval: Infinity });
  return <details className="taskResultChanges" onToggle={event => { event.stopPropagation(); setOpen(event.currentTarget.open); }}>
    <summary>Что изменено</summary>
    {open ? <WorkshopDataNotice data={data} /> : null}
    {data.value?.note ? <p>{data.value.note}</p> : null}
    {data.value?.files.map(file => <details key={file.path} onToggle={event => event.stopPropagation()}><summary>{file.path}</summary>
      {file.hidden ? <p>{file.hidden}</p> : <pre className="opsLog taskDiff">{file.text!.split("\n").map((line, index) => <span key={index} data-line={/^\+(?!\+\+)/.test(line) ? "add" : /^-(?!--)/.test(line) ? "del" : undefined}>{line + "\n"}</span>)}</pre>}
      {file.truncated ? <p>Показано начало изменений.</p> : null}</details>)}
    {data.value && data.value.total > data.value.files.length ? <p>Показаны первые {data.value.files.length} файлов из {data.value.total}.</p> : null}
  </details>;
}

/** Documents a person reads or listens to. Programs, scripts, pages and files that can carry macros are opened from the folder, knowingly. */
export const OPENABLE = /\.(pdf|docx|xlsx|pptx|odt|ods|rtf|txt|md|csv|png|jpe?g|webp|gif|mp4|webm|mp3|wav|ogg)$/i;
function ResultFiles({ apiBase, taskId, names }: { apiBase: string; taskId: string; names: string[] }) {
  const [busy, setBusy] = useState<number>(), [message, setMessage] = useState("");
  const files = names.map((name, index) => ({ name, index })).filter(file => OPENABLE.test(file.name));
  if (!files.length) return null;
  const open = async (index: number) => {
    setBusy(index); setMessage("");
    try { await workshopRequest(apiBase, "/api/agent-ops/tasks/" + encodeURIComponent(taskId) + "/open-file", { method: "POST", body: JSON.stringify({ index }) }, true, 20_000); setMessage("Открыто: " + names[index]); }
    catch (reason) { setMessage(humanError(reason)); }
    finally { setBusy(undefined); }
  };
  return <details onToggle={event => event.stopPropagation()}><summary>Открыть документ в своей программе ({files.length})</summary>
    {files.slice(0, 40).map(file => <button type="button" className="secretaryButton" key={file.index} disabled={busy !== undefined} aria-label={"Открыть " + file.name} onClick={() => void open(file.index)}>{file.name}</button>)}
    {message ? <small role="status">{message}</small> : null}</details>;
}

function ResultActions({ apiBase, task, reviewId }: { apiBase: string; task: AgentOpsStatus["tasks"][number]; reviewId?: string }) {
  const [note, setNote] = useState(""), [busy, setBusy] = useState(false), [message, setMessage] = useState("");
  const base = "/api/agent-ops/tasks/" + encodeURIComponent(task.id);
  const post = async (path: string, body: object, done: string) => {
    setBusy(true); setMessage("");
    try { await workshopRequest(apiBase, base + path, { method: "POST", body: JSON.stringify(body) }, true, 20_000); setMessage(done); window.dispatchEvent(new Event("snarkroute:agent-ops-changed")); return true; }
    catch (reason) { setMessage(humanError(reason)); return false; }
    finally { setBusy(false); }
  };
  return <div className="taskResultActions">
    {task.workdir ? <button type="button" className="secretaryButton" disabled={busy} onClick={() => void post("/open-folder", {}, "Папка открыта в Проводнике.")}>Открыть папку</button> : null}
    {reviewId ? <details onToggle={event => event.stopPropagation()}><summary>На доработку</summary>
      <textarea rows={3} maxLength={6000} value={note} placeholder="Что исправить" aria-label={"Замечания: " + task.title} onChange={event => setNote(event.target.value)} />
      <button type="button" className="secretaryButton" disabled={busy || !note.trim()} onClick={() => void post("/owner-review", { reviewId, decision: "rework", note: note.trim() }, "Замечания сохранены. Выбери исполнителя в разделе «Задачи».").then(ok => { if (ok) setNote(""); })}>Вернуть на доработку</button>
    </details> : null}
    {message ? <small role="status">{message}</small> : null}
  </div>;
}

/** Progress is only what the Acceptor confirmed; without a check there is no percentage to show. */
export function confirmedCriteria(task: { lastDecision?: unknown; criteria?: unknown[] }): string | undefined {
  const rows = (task.lastDecision as { criteria?: Array<{ status?: string }> } | undefined)?.criteria;
  if (!rows?.length) return task.criteria?.length ? `Условий приёмки: ${task.criteria.length}, проверка впереди` : undefined;
  return `Подтверждено условий: ${rows.filter(row => row.status === "confirmed").length} из ${rows.length}`;
}

function ActiveTask({ apiBase, task, taskLink }: { apiBase: string; task: AgentOpsStatus["tasks"][number]; taskLink: (id: string) => string }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const view: TaskView | undefined = task.view, progress = confirmedCriteria(task), moved = progressText(task);
  const act = async (path: string) => {
    setBusy(true); setError("");
    try { await workshopRequest(apiBase, "/api/agent-ops/tasks/" + encodeURIComponent(task.id) + path, { method: "POST", body: "{}" }, true, 20_000); window.dispatchEvent(new Event("snarkroute:agent-ops-changed")); }
    catch (reason) { setError(humanError(reason)); }
    finally { setBusy(false); }
  };
  return <article className="todayActive">
    <a href={taskLink(task.id)}>{task.title}</a>
    <p>{view ? `${STATUS_ICON[view.status]} ${view.label}${view.stage && view.stage !== view.label ? ` · ${view.stage}` : ""}. ${view.reason}` : task.reason}{task.executor ? ` · ${task.actualModel ? `${task.executor}, ${task.actualModel}` : task.executor}` : ""}</p>
    <small>{[progress, moved].filter(Boolean).join(" · ")}</small>
    <div className="taskResultActions">
      <button type="button" className="secretaryButton" disabled={busy} onClick={() => void act("/pause")}>Пауза</button>
      <button type="button" className="secretaryButton" disabled={busy} onClick={() => void act("/cancel")}>Отменить</button>
    </div>
    {error ? <small role="alert">{error}</small> : null}
  </article>;
}

function ShortcutsBlock({ onNavigate, onOpenApp }: { onNavigate: (section: string, id?: string) => void; onOpenApp: (id: string) => void }) {
  const [state, setState] = useState(readShortcuts);
  useEffect(() => {
    const read = () => setState(readShortcuts());
    read(); window.addEventListener(SHORTCUTS_EVENT, read); window.addEventListener("storage", read);
    return () => { window.removeEventListener(SHORTCUTS_EVENT, read); window.removeEventListener("storage", read); };
  }, []);
  const apps = frequentApps(state);
  const row = (title: string, items: Array<{ id: string; title: string }>, open: (id: string) => void) => items.length ? <div className="todayShortcuts"><small>{title}</small>
    {items.map(item => <button type="button" className="secretaryButton" key={item.id} onClick={() => open(item.id)}>{item.title}</button>)}</div> : null;
  return <>{row("Последние проекты", state.projects.slice(0, 6), id => onNavigate("projects", id))}{row("Частые приложения", apps, onOpenApp)}{row("Избранные инструменты", state.tools, id => onNavigate("tools", id))}
    {!state.projects.length && !apps.length && !state.tools.length ? <p>Здесь появятся проекты и приложения, которые ты открываешь, и инструменты со звёздочкой.</p> : null}</>;
}

function ResultCard({ apiBase, task, taskLink, onSeen, fresh }: {
  fresh: boolean;
  apiBase: string;
  task: AgentOpsStatus["tasks"][number];
  taskLink: (id: string) => string;
  onSeen: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const { revision, hasToken } = useOwnerSession();
  const base = "/api/agent-ops/tasks/" + encodeURIComponent(task.id);
  const path = base + "/result";
  const result = useWorkshopResource(apiBase + path + "@" + revision,
    signal => workshopRequest<{ result: { summary?: string; artifactPath?: string; changedFiles?: string[] } | null }>(apiBase, path, { signal }, true),
    { enabled: open && hasToken, interval: Infinity });
  const details = result.value?.result;
  const textPath = base + "/text-result";
  const body = useWorkshopResource(apiBase + textPath + "@" + revision,
    signal => workshopRequest<{ text: string | null; truncated: boolean }>(apiBase, textPath, { signal }, true),
    { enabled: open && hasToken && !!details?.artifactPath, interval: Infinity });
  useEffect(() => {
    if (open && result.state === "ready" && details && (!details.artifactPath || body.state === "ready")) onSeen(task.id);
  }, [open, result.state, details, body.state, task.id, onSeen]);
  return <details className="todayResult" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{task.title}{fresh ? <> <small className="todayFresh">новое</small></> : null}</summary>
    <WorkshopDataNotice data={result} />
    {details?.summary ? <p>{details.summary}</p> : null}
    {details?.changedFiles?.length ? <p>Изменено файлов {details.changedFiles.length}</p> : null}
    {open && details?.changedFiles?.length ? <ResultMedia apiBase={apiBase} taskId={task.id} names={details.changedFiles} /> : null}
    {details?.artifactPath ? <WorkshopDataNotice data={body} /> : null}
    {body.value?.text ? <><pre className="opsLog">{body.value.text}</pre>{body.value.truncated ? <p>Показано начало результата.</p> : null}</> : null}
    {open && hasToken && details?.changedFiles?.length ? <ResultFiles apiBase={apiBase} taskId={task.id} names={details.changedFiles} /> : null}
    {open && details?.changedFiles?.length ? <ResultChanges apiBase={apiBase} taskId={task.id} /> : null}
    {open && hasToken ? <ResultActions apiBase={apiBase} task={task} reviewId={(task.lastDecision as { id?: string } | undefined)?.id} /> : null}
    <a href={taskLink(task.id)}>Открыть поручение</a>
  </details>;
}

export function WorkshopToday({ apiBase, owner, data, taskLink, attention, preset, sections = [], onNavigate = () => undefined, onOpenApp = () => undefined }: {
  sections?: Array<{ id: string; label: string }>;
  onNavigate?: (section: string, id?: string) => void;
  onOpenApp?: (id: string) => void;
  apiBase: string;
  owner: boolean;
  data: DataSnapshot<AgentOpsStatus>;
  taskLink: (id: string) => string;
  attention: AttentionView & { defer?: (rows: AttentionRow[], ms: number) => void };
  preset?: Preset;
}) {
  const [draft, setDraft] = useState(readDraft);
  const currentKey = useRef(draft.key);
  const latest = useRef(draft);
  const [incoming, setIncoming] = useState<Preset>();
  const [adding, setAdding] = useState(false);
  const addingRef = useRef(false);
  const [storageError, setStorageError] = useState("");
  const [showContext, setShowContext] = useState(false);
  const [layout, setLayout] = useState(storedTodayLayout);
  useEffect(() => {
    try { localStorage.setItem(todayLayoutKey, JSON.stringify(layout)); } catch { /* optional persistence */ }
  }, [layout]);
  function toggleBlock(id: TodayBlockId, property: "pinned" | "hidden") {
    setLayout(previous => previous.map(block => block.id === id ? { ...block, [property]: !block[property] } : block));
  }
  function moveBlock(id: TodayBlockId, direction: -1 | 1) {
    setLayout(previous => moveTodayBlock(previous, id, direction));
  }
  const [sent, setSent] = useState(readSentOrders);
  const [start, setStart] = useState(readStartSection);
  const [onlyNew, setOnlyNew] = useState(false);
  const [seen, setSeen] = useState(readSeenResults);
  const markSeen = useCallback((id: string) => {
    setSeen(previous => {
      if (previous.includes(id)) return previous;
      const next = [...previous, id].slice(-200);
      try { localStorage.setItem(seenResultsKey, JSON.stringify(next)); } catch { /* optional persistence */ }
      return next;
    });
  }, []);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<string>();
  function saveDraft(next: Draft) {
    currentKey.current = next.key;
    latest.current = next;
    setDraft(next);
    try { localStorage.setItem(draftKey, JSON.stringify(next)); setStorageError(""); }
    catch { setStorageError("Браузер не сохранил черновик. Не перезагружайте страницу."); }
  }
  const lastPreset = useRef<Preset>();
  useEffect(() => {
    if (!preset || preset === lastPreset.current) return;
    lastPreset.current = preset;
    setShowContext(false);
    setSaved("");
    setError("");
    setLayout(old => old.map(block => block.id === "compose" && block.hidden ? { ...block, hidden: false } : block));
    if (preset.text && draft.text.trim() && draft.text !== preset.text) setIncoming(preset);
    else {
      setIncoming(undefined);
      saveDraft({ ...draft, ...preset, text: preset.text ?? draft.text, key: crypto.randomUUID() });
    }
    requestAnimationFrame(() => document.getElementById("workshop-task-draft")?.focus());
  }, [draft, preset]);
  function changeDraft(next: Partial<Draft>) { saveDraft({ ...latest.current, ...next, key: crypto.randomUUID() }); }
  function acceptText(mode: "append" | "replace") {
    if (!incoming?.text) return;
    try {
      changeDraft({ ...incoming, text: mergePrompt(draft.text, incoming.text, mode) });
      setIncoming(undefined);
      setError("");
    } catch (reason) { setError((reason as Error).message); }
  }
  async function addFiles(files: File[]) {
    if (!files.length || sending || addingRef.current || !owner) return;
    addingRef.current = true;
    setAdding(true);
    setError("");
    try {
      const batch = await remember(latest.current.files ?? [], files);
      changeDraft({ files: [...(latest.current.files ?? []), ...batch] });
    } catch (reason) { setError((reason as Error).message || "Не удалось сохранить вложения."); }
    finally { setAdding(false); addingRef.current = false; }
  }
  function removeFile(id: string) {
    const items = latest.current.files ?? [];
    changeDraft({ files: items.filter(file => file.id !== id) });
    void forget(items.filter(file => file.id === id)).catch(() => setError("Браузер не удалил локальную копию вложения."));
  }
  const expectedResult = [draft.expectedResult?.trim(), draft.format?.trim() && "Формат — " + draft.format.trim()].filter(Boolean).join("\n");
  const doneCriteria = [...(draft.criteria ?? "").split("\n"), draft.review || ""].map(s => s.trim()).filter(Boolean);
  const conditions = [draft.format?.trim() && "Формат результата — " + draft.format.trim(), draft.review].filter(Boolean);
  const prompt = [draft.text.trim(), ...conditions].join("\n\n");
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft.text.trim() || sending || addingRef.current || incoming || !owner) return;
    setSending(true);
    setError("");
    try {
      if (expectedResult.length > 4000) throw Error("Сократите ожидаемый результат вместе с форматом до 4 000 символов.");
      const links = validLinks(draft.links);
      const deadline = draft.deadline ? new Date(draft.deadline) : undefined;
      if (deadline && !(deadline.getTime() > Date.now())) throw Error("Укажите будущую дату и время.");
      const attachments = await uploads(draft.files);
      const response = await workshopRequest<{ taskId: string }>(apiBase, "/api/agent-ops/handoff/prepare", {
        method: "POST",
        body: JSON.stringify({
          title: prompt.split("\n")[0].slice(0, 100), summary: prompt, prompt,
          source: "Мастерская · Сегодня", idempotencyKey: draft.key, ...projectPayload(draft),
          runWhen: draft.runWhen, kind: draft.kind, priority: draft.priority, expectedResult: expectedResult || undefined,
          doneCriteria, deadline: deadline?.toISOString(),
          attachments: attachments.length ? attachments : undefined, links: links.length ? links : undefined,
        }),
      }, true, 45_000);
      if (!response.taskId) throw new Error("Сервер не вернул номер поручения.");
      setSaved(response.taskId);
      setSent(rememberOrder({ taskId: response.taskId, at: new Date().toISOString(), text: draft.text, projectId: draft.projectId, project: draft.project, workspace: draft.workspace }));
      if (currentKey.current === draft.key) {
        setShowContext(false);
        saveDraft({ text: "", key: crypto.randomUUID() });
        void forget(draft.files).catch(() => setError("Не удалось удалить локальную копию материалов."));
      }
      window.dispatchEvent(new Event("snarkroute:agent-ops-changed"));
    } catch (reason) {
      setError(humanError(reason));
    } finally { setSending(false); }
  }
  const tasks = owner ? data.value?.tasks : undefined;
  const active = tasks?.filter(task => task.view ? ["running", "checking", "fixing", "queued"].includes(task.view.status) : ["running", "queued", "waiting_window", "waiting_resources", "waiting_executor", "awaiting_verification"].includes(task.state));
  const complete = tasks?.filter(task => task.state === "verified");
  const fresh = complete?.filter(task => !seen.includes(task.id)).length;
  const blocks: Record<TodayBlockId, ReactNode> = {
    compose: <form className="workshopDeskCard workshopCompose" style={{ gridColumn: "1 / -1" }} onSubmit={event => void submit(event)}
      onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDrop={event => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        void addFiles(Array.from(event.dataTransfer.files));
      }}
      onPaste={event => {
        if (!event.clipboardData.files.length) return;
        event.preventDefault();
        const files = Array.from(event.clipboardData.files).map(file => file.type.startsWith("image/")
          ? new File([file], "Вставка-" + crypto.randomUUID().slice(0, 8) + "." + file.type.slice(6), { type: file.type })
          : file);
        void addFiles(files);
      }}>
      <label htmlFor="workshop-task-draft">{blockTitles.compose}</label>
      <textarea id="workshop-task-draft" rows={4} maxLength={12000} placeholder="Что нужно сделать?" value={draft.text}
        disabled={sending} onChange={event => changeDraft({ text: event.target.value })} />
      {incoming && <div className="taskDraftDecision" role="group" aria-label="Текст из палитры">
        <strong>Уже есть черновик. Как использовать новый текст?</strong>
        <pre>{incoming.text}</pre>
        {incoming.project && <small>Выбран проект «{incoming.project}»</small>}
        <div className="taskMaterialActions">
          <button type="button" className="secretaryButton" onClick={() => acceptText("append")}>Добавить к черновику</button>
          <button type="button" className="secretaryButton" onClick={() => acceptText("replace")}>Заменить текст</button>
          <button type="button" className="secretaryButton" onClick={() => setIncoming(undefined)}>Отмена</button>
        </div>
      </div>}
      {storageError && <p role="alert">{storageError}</p>}
      {owner && <TaskAttachments items={draft.files ?? []} links={draft.links ?? ""} setLinks={links => changeDraft({ links })}
        loading={adding} disabled={adding || sending} add={batch => void addFiles(batch)} remove={removeFile} />}
      {draft.workspace && <div className="projectDraft">
        <span>Проект · {draft.project || draft.workspace} </span>
        <button className="secretaryButton" type="button" disabled={sending} onClick={() => {
          setShowContext(false); saveDraft({ ...detachProject(draft), key: crypto.randomUUID() });
        }}>Отвязать</button>
        {draft.projectId && owner ? <details open={showContext} onToggle={event => setShowContext(event.currentTarget.open)}>
          <summary>Что войдёт в поручение</summary>
          {showContext && <ProjectContext key={draft.projectId} apiBase={apiBase} link={draft} prompt={prompt} />}
        </details> : !draft.projectId ? <p>В старом черновике указана только папка. Для подбора материалов выберите проект заново.</p> : null}
      </div>}
      <details className="workshopTaskConditions">
        <summary>Условия поручения</summary>
        <div>
          <label>Тип работы <select value={draft.kind ?? "code_edit"} disabled={sending}
            onChange={event => changeDraft({ kind: event.target.value as Kind })}>
            <option value="code_edit">Изменение проекта</option><option value="code_review">Проверка кода</option><option value="text">Текст</option><option value="analysis">Анализ</option>
          </select></label>
          <label>Приоритет <select value={draft.priority ?? "normal"} disabled={sending}
            onChange={event => changeDraft({ priority: event.target.value as Priority })}>
            <option value="low">Низкий</option><option value="normal">Обычный</option><option value="high">Высокий</option><option value="urgent">Срочный</option>
          </select></label>
          <label>Когда запускать из очереди <select value={draft.runWhen ?? ""} disabled={sending}
            onChange={event => changeDraft({ runWhen: event.target.value === "computer_free" ? "computer_free" : undefined })}>
            <option value="">Как только можно</option><option value="computer_free">Когда компьютер свободен (ночью)</option>
          </select></label>
          <label>Срок по местному времени <input type="datetime-local" value={draft.deadline ?? ""} disabled={sending}
            onChange={e => changeDraft({ deadline: e.target.value })} /></label>
          <label>Формат результата <input value={draft.format ?? ""} placeholder="Например, PNG или таблица XLSX" maxLength={160} disabled={sending}
            onChange={e => changeDraft({ format: e.target.value })} /></label>
          <label>Что проверить <select value={draft.review ?? ""} disabled={sending} onChange={e => changeDraft({ review: e.target.value })}>
            <option value="">По критериям приёмки</option>
            <option>Проверить результат и приложить подтверждение.</option>
            <option>Проверить результат, граничные случаи и регрессии. Приложить отчёт.</option>
          </select></label>
          <label>Ожидаемый результат <input value={draft.expectedResult ?? ""} disabled={sending} maxLength={4000}
            onChange={event => changeDraft({ expectedResult: event.target.value })} /></label>
          <label>Критерии приёмки, по одному на строку <textarea value={draft.criteria ?? ""} disabled={sending} rows={3} maxLength={6000}
            onChange={event => changeDraft({ criteria: event.target.value })} /></label>
        </div>
      </details>
      <details className="taskDraftPreview">
        <summary>Предпросмотр поручения</summary>
        <pre>{prompt || "Введите текст поручения"}</pre>
        {expectedResult && <p>Ожидаемый результат — {expectedResult}</p>}
        {doneCriteria.length > 0 && <ul>{doneCriteria.map((item, index) => <li key={index}>{item}</li>)}</ul>}
        {draft.runWhen && <span>Из очереди начнётся в режиме «Компьютер свободен»</span>}
        {draft.deadline && <span>Срок — {new Date(draft.deadline).toLocaleString("ru-RU")}</span>}
        {draft.files?.map(file => <span key={file.id}>{file.name}</span>)}
        {draft.links && <pre>{draft.links}</pre>}
        {draft.projectId && <small>Источники проекта «{draft.project}» показаны в разделе «Что войдёт в поручение».</small>}
        <small>После сохранения вы сможете выбрать исполнителя и модель. Автоматического запуска и оплаты нет.</small>
      </details>
      <button className="secretaryButton primary" type="submit" disabled={!owner || sending || adding || !!incoming || !draft.text.trim()}>{sending ? "Сохраняю…" : "Подготовить к передаче"}</button>
      {saved ? <p role="status"><a href={taskLink(saved)}>Поручение готово к передаче</a></p> : null}
      {error ? <p className="errorBanner" role="alert">{error}</p> : null}
      {owner && sent.length ? <details className="taskSentOrders"><summary>Прежние поручения ({sent.length})</summary>
        <ul>{sent.map(order => <li key={order.taskId}><a href={taskLink(order.taskId)}>{order.text.split("\n")[0]!.slice(0, 100)}</a> · {new Date(order.at).toLocaleString("ru-RU")}{order.project ? ` · ${order.project}` : ""}{" "}
          <button type="button" className="secretaryButton" disabled={sending} aria-label={"Взять текст: " + order.text.split("\n")[0]!.slice(0, 100)} onClick={() => {
            const next: Preset = { text: order.text, projectId: order.projectId, project: order.project, workspace: order.workspace };
            setSaved(""); setError("");
            if (draft.text.trim() && draft.text !== order.text) setIncoming(next); else changeDraft(next);
            document.getElementById("workshop-task-draft")?.focus();
          }}>Взять текст</button></li>)}</ul></details> : null}
    </form>,
    attention: <section className="workshopDeskCard">
      <h2>{blockTitles.attention}</h2>
      {owner ? <TodayAttention view={attention} taskLink={taskLink} /> : <p>Вопросы доступны после входа.</p>}
    </section>,
    active: <section className="workshopDeskCard">
      <h2>{blockTitles.active}</h2>
      {!owner ? <p>Поручения доступны после входа.</p> : <WorkshopDataNotice data={data} />}
      {data.state === "ready" && active?.length === 0 ? <p>Активных поручений нет.</p> : null}
      {active?.slice(0, 6).map(task => <ActiveTask key={task.id} apiBase={apiBase} task={task} taskLink={taskLink} />)}
    </section>,
    results: <section className="workshopDeskCard">
      <h2>{blockTitles.results}</h2>
      {data.state === "ready" && complete?.length === 0 ? <p>Принятых результатов в списке нет.</p> : null}
      {fresh ? <label><input type="checkbox" checked={onlyNew} onChange={event => setOnlyNew(event.target.checked)} /> Только непросмотренные ({fresh})</label> : complete?.length ? <p>Все результаты просмотрены.</p> : null}
      {complete ? complete.filter(task => !onlyNew || !fresh || !seen.includes(task.id)).slice(0, 6).sort((a, b) => Number(seen.includes(a.id)) - Number(seen.includes(b.id)))
        .map(task => <ResultCard key={task.id} apiBase={apiBase} task={task} taskLink={taskLink} onSeen={markSeen} fresh={!seen.includes(task.id)} />) : null}
      {owner ? null : <a href="#goals">Открыть задачи</a>}
    </section>,
    shortcuts: <section className="workshopDeskCard">
      <h2>{blockTitles.shortcuts}</h2>
      <ShortcutsBlock onNavigate={onNavigate} onOpenApp={onOpenApp} />
    </section>,
  };
  const visibleBlocks = visibleTodayBlocks(layout);

  return <div className="workshopDesk">
    <h1>Сегодня</h1>
    <div className="workshopDeskGrid">
      {visibleBlocks.map(({ id }) => <Fragment key={id}>{blocks[id]}</Fragment>)}
    </div>
    <details className="workshopTaskConditions">
      <summary>Настроить блоки</summary>
      <div>
        {[...visibleBlocks, ...layout.filter(block => block.hidden)].map(block => {
          const title = blockTitles[block.id];
          const peers = visibleBlocks.filter(peer => peer.pinned === block.pinned);
          const index = peers.indexOf(block);
          return <div key={block.id} role="group" aria-label={title}>
            <strong>{title}</strong>
            <div>
              <button className="secretaryButton" type="button" onClick={() => toggleBlock(block.id, "hidden")}>
                {block.hidden ? "Показать" : "Скрыть"}
              </button>{" "}
              <button className="secretaryButton" type="button" disabled={block.hidden} onClick={() => toggleBlock(block.id, "pinned")}>
                {block.pinned ? "Открепить" : "Закрепить"}
              </button>{" "}
              <button className="secretaryButton" type="button" disabled={index <= 0} onClick={() => moveBlock(block.id, -1)}>
                Выше
              </button>{" "}
              <button className="secretaryButton" type="button" disabled={index < 0 || index >= peers.length - 1} onClick={() => moveBlock(block.id, 1)}>
                Ниже
              </button>
            </div>
          </div>;
        })}
        <button className="secretaryButton" type="button" onClick={() => setLayout(readTodayLayout(null))}>Сбросить настройку</button>
        {sections.length ? <label>Открывать Мастерскую на разделе <select value={start} onChange={event => { if (saveStartSection(event.target.value)) setStart(event.target.value); }}>
          <option value="last">Где остановился</option>{sections.map(section => <option key={section.id} value={section.id}>{section.label}</option>)}</select></label> : null}
      </div>
    </details>
  </div>;
}
