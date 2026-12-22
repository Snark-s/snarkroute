import { useEffect, useState } from "react";
import type { ProjectView } from "../../server/src/libraries/project-view";
import { type ProjectLink, projectFilePath, projectPayload } from "./projectLinks";
import { useWorkshopActive } from "./workshopActivity";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import { dataFailure, type DataSnapshot, humanError } from "./workshopResource";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import { MediaPreview } from "./TaskAttachments";
import { ProjectCard, ProjectFacts } from "./ProjectCard";
import "./projectContext.css";

type Props = {
  apiBase: string;
  link: ProjectLink;
  prompt?: string;
  onOpenTask?: (id: string) => void;
  onOpenBoojum?: (file: string) => void;
  onOpenApp?: (id: string) => void;
};
const types = { reference: "Референсы", document: "Документы", media: "Медиа", route: "Маршруты" };
export const states: Record<string, string> = {
  paused: "На паузе", running: "В работе", queued: "В очереди", verified: "Принято", blocked: "Заблокировано",
  failed: "Ошибка", cancelled: "Отменено", awaiting_verification: "На проверке", unknown_outcome: "Исход неизвестен",
  waiting_resources: "Ожидает ресурсы", waiting_executor: "Ожидает исполнителя", waiting_window: "Ожидает окно",
};

type Preview = { mime?: string; data?: string; text?: string; truncated?: boolean; note?: string };
type Versions = { current: { modified: string; bytes: number }; changed?: boolean; note?: string; versions: Array<{ id: string; at: string; author: string; title: string }> };
function FileActions({ apiBase, link, file }: { apiBase: string; link: ProjectLink; file: string }) {
  const [versions, setVersions] = useState<Versions>(), [preview, setPreview] = useState<Preview>(), [message, setMessage] = useState("");
  const send = <T,>(action: "show" | "versions" | "preview" | "open") => workshopRequest<T>(apiBase, "/api/agent-ops/project-file", { method: "POST", body: JSON.stringify({ ...projectPayload(link), file, action }) }, true, 30_000);
  const run = (job: Promise<unknown>) => { setMessage(""); void job.catch(reason => setMessage(humanError(reason))); };
  return <>
    <button type="button" aria-expanded={Boolean(preview)} onClick={() => preview ? setPreview(undefined) : run(send<Preview>("preview").then(setPreview))}>Просмотр</button>
    <button type="button" onClick={() => run(send("open"))}>Открыть в программе</button>
    <button type="button" onClick={() => run(send("show"))}>Показать в папке</button>
    <button type="button" aria-expanded={Boolean(versions)} onClick={() => versions ? setVersions(undefined) : run(send<Versions>("versions").then(setVersions))}>Версии</button>
    {message && <small role="alert">{message}</small>}
    {preview && <div className="projectPreview">{preview.note && <small>{preview.note}</small>}{preview.data && <MediaPreview name={file} src={`data:${preview.mime};base64,${preview.data}`} />}{preview.text !== undefined && <pre>{preview.text || "Файл пуст."}</pre>}{preview.truncated && <small>Показано начало файла.</small>}</div>}
    {versions && <div className="projectVersions"><small>Сейчас · {new Date(versions.current.modified).toLocaleString("ru-RU")} · {Math.max(1, Math.round(versions.current.bytes / 1024))} КБ{versions.changed ? " · есть несохранённые в git правки" : ""}</small>
      {versions.note && <small>{versions.note}</small>}
      {versions.versions.map(item => <small key={item.id}>{new Date(item.at).toLocaleString("ru-RU")} · {item.title} · {item.author}</small>)}</div>}
  </>;
}

function ProjectFiles({ view, apiBase, link, onOpenBoojum, onOpenTask }: Pick<Props, "apiBase" | "link" | "onOpenBoojum" | "onOpenTask"> & { view: ProjectView }) {
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("");
  const [extension, setExtension] = useState("");
  const [version, setVersion] = useState(""), [task, setTask] = useState("");
  const [inside, setInside] = useState<{ query: string; found: Array<{ path: string; line: number; text: string }>; read: number; skipped: number }>(), [insideError, setInsideError] = useState("");
  const authors = new Map(view.files.flatMap(row => (row.origins ?? []).map(item => [item.taskId, item.title] as const)));
  const week = Date.now() - 7 * 86_400_000;
  const matchesVersion = (row: ProjectView["files"][number]) => !version || (version === "week" ? Date.parse(row.modified) >= week : version === "saved" ? row.tracked === true : version === "changed" ? row.changed === true : row.tracked === false && !row.attached);
  const searchInside = async () => {
    setInsideError("");
    try { const text = query.trim(); setInside({ query: text, ...await workshopRequest<{ found: Array<{ path: string; line: number; text: string }>; read: number; skipped: number }>(apiBase, "/api/agent-ops/project-search", { method: "POST", body: JSON.stringify({ ...projectPayload(link), query: text }) }, true, 30_000) }); }
    catch (reason) { setInside(undefined); setInsideError(humanError(reason)); }
  };
  const files = view.files.filter(row => (!kind || row.kind === kind) && (!extension || row.path.toLowerCase().endsWith("." + extension))
    && matchesVersion(row) && (!task || row.origins?.some(item => item.taskId === task)) && row.path.toLowerCase().includes(query.trim().toLowerCase()));
  const extensions = [...new Set(view.files.map(row => row.path.split(".").pop()!.toLowerCase()))].sort();
  return <details className="workshopDiscoveryDetails">
    <summary>Материалы проекта · {view.files.length}</summary>
    {view.files.length > 0 && <div className="projectFilters">
      <input type="search" aria-label="Найти материал" placeholder="Название или папка" value={query} onChange={e => setQuery(e.target.value)} />
      <select aria-label="Тип материала" value={kind} onChange={e => setKind(e.target.value)}>
        <option value="">Все типы</option>
        {Object.entries(types).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select>
      <select aria-label="Формат файла" value={extension} onChange={e => setExtension(e.target.value)}>
        <option value="">Все форматы</option>
        {extensions.map(ext => <option key={ext}>{ext}</option>)}
      </select>
      <select aria-label="Версии и правки" value={version} onChange={e => setVersion(e.target.value)}>
        <option value="">Любые версии</option><option value="week">Изменены за неделю</option><option value="saved">Есть в git</option><option value="changed">Есть несохранённые правки</option><option value="loose">Нет в git</option>
      </select>
      {authors.size > 0 && <select aria-label="Поручение, менявшее файл" value={task} onChange={e => setTask(e.target.value)}>
        <option value="">Любые поручения</option>{[...authors].map(([id, title]) => <option key={id} value={id}>{title}</option>)}
      </select>}
      <button type="button" disabled={query.trim().length < 2} onClick={() => void searchInside()}>Искать внутри файлов</button>
    </div>}
    {insideError && <small role="alert">{insideError}</small>}
    {inside && <div className="projectInside" role="status"><small>Внутри файлов «{inside.query}»: {inside.found.length ? `строк ${inside.found.length}` : "ничего"}. Прочитано файлов {inside.read}{inside.skipped ? `, пропущено ${inside.skipped}` : ""}.</small>
      <ul className="projectHistory">{inside.found.map(row => <li key={row.path + row.line}><button type="button" onClick={() => { setQuery(row.path); setInside(undefined); }}>{row.path}:{row.line}</button> {row.text}</li>)}</ul></div>}
    {!files.length && <p>В просмотренных папках нет подходящих файлов.</p>}
    <ul className="projectHistory">{files.map(file => {
      const path = projectFilePath(view.project.path, file.path);
      return <li key={file.path}>
        <strong>{file.path}</strong><small>{[types[file.kind], file.missing ? "файла больше нет на этом месте" : new Date(file.modified).toLocaleString("ru-RU"), file.attached && "привязан, лежит вне папки проекта", file.changed && "есть несохранённые в git правки"].filter(Boolean).join(" · ")}</small>
        {file.kind === "route" && path && onOpenBoojum && <button type="button" onClick={() => onOpenBoojum(file.path)}>Открыть в Boojum</button>}
        {!file.missing && <FileActions apiBase={apiBase} link={link} file={file.path} />}
        {file.origins?.map(item => <button key={item.taskId + ":" + item.attempt} type="button" title={new Date(item.at).toLocaleString("ru-RU")} onClick={() => onOpenTask?.(item.taskId)}>{item.created ? "Создан поручением" : "Изменён поручением"} · {item.title}</button>)}
      </li>;
    })}</ul>
  </details>;
}

function ProjectHistory({ view, onOpenTask }: Pick<Props, "onOpenTask"> & { view: ProjectView }) {
  return <details className="workshopDiscoveryDetails">
    <summary>Поручения и результаты · {view.totalTasks}</summary>
    {!view.tasks.length && <p>В доступной истории нет поручений этого проекта.</p>}
    {view.tasks.length < view.totalTasks && <small>Показаны последние {view.tasks.length} по времени обновления.</small>}
    <ul className="projectHistory">{view.tasks.map(task => <li key={task.id}>
      <button type="button" onClick={() => onOpenTask?.(task.id)}>{task.title}</button>
      <small>{[states[task.state] || task.state, task.executor, "попыток " + task.attempts, task.failureClass,
        new Date(task.updatedAt).toLocaleString("ru-RU")].filter(Boolean).join(" · ")}</small>
      {task.state === "verified" && task.result && <p>{task.result}</p>}
      {task.cost != null && <small>Расход провайдера по результату · {task.cost}</small>}
    </li>)}</ul>
  </details>;
}

export function ProjectContext({ apiBase, link, prompt, onOpenTask, onOpenBoojum, onOpenApp }: Props) {
  const { projectId, workspace } = link;
  const { revision } = useOwnerSession();
  const active = useWorkshopActive();
  const [retry, setRetry] = useState(0);
  const [data, setData] = useState<DataSnapshot<ProjectView>>({ state: "loading" });
  const [busy, setBusy] = useState(true);
  const preview = prompt !== undefined;
  useEffect(() => {
    if (!active || !projectId || !workspace) return;
    const controller = new AbortController();
    const { signal } = controller;
    // A refresh keeps the open lists of the same project on the screen. A preview must never show an older text.
    setData(old => !preview && old.state === "ready" && old.value?.project.id === projectId ? old : { state: "loading" });
    setBusy(true);
    const load = async () => {
      try {
        const { context } = await workshopRequest<{ context: ProjectView }>(apiBase, "/api/agent-ops/project-context", {
          method: "POST", signal, body: JSON.stringify({ ...projectPayload({ projectId, workspace }), prompt }),
        }, true);
        if (context.project.id !== projectId) throw new Error("Проект изменился. Выберите его заново.");
        if (!signal.aborted) setData({ state: "ready", value: context });
      } catch (reason) { if (!signal.aborted) setData(dataFailure(reason)); }
      finally { if (!signal.aborted) setBusy(false); }
    };
    const timer = setTimeout(() => void load(), preview ? 350 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [active, apiBase, projectId, workspace, revision, prompt, preview, retry]);

  const view = data.state === "ready" && data.value?.project.id === projectId ? data.value : undefined;
  return <section className="projectContext" aria-label={preview ? "Контекст поручения" : "Контекст проекта"}>
    <div className="workshopDiscoveryToolbar">
      <strong>{preview ? "Сведения для исполнителя" : "Контекст проекта"}</strong>
      <button type="button" className="secretaryButton" disabled={busy} onClick={() => setRetry(n => n + 1)}>Обновить сведения</button>
    </div>
    <WorkshopDataNotice data={data} />
    {view && <>
      {view.warnings.map(message => <p role="status" className="projectWarning" key={message}>{message}</p>)}
      {preview ? <>
        <small>Перед сохранением Мастерская заново проверит источники. Готовый текст можно проверить в поручении до запуска.</small>
        <pre>{view.prompt}</pre>
      </> : <>
        <ProjectCard apiBase={apiBase} link={link} view={view} onOpenApp={onOpenApp} onSaved={() => { setRetry(n => n + 1); window.dispatchEvent(new Event("snarkroute:project-cards-changed")); }} />
        <dl>{view.entries.filter(item => !item.taskId && item.source !== "Файлы проекта"
          && (item.source !== "Карточка владельца" || item.label === "Описание")).map(item =>
          <div key={item.label + item.source}><dt>{item.label}</dt><dd>{item.text}<small>{item.source}</small></dd></div>)}</dl>
        {view.entries.filter(item => item.label === "Заметка агента").map(item =>
          <p key={item.source}>Заметка агента · {item.text} <small>{item.source}</small></p>)}
        <ProjectFiles view={view} apiBase={apiBase} link={link} onOpenBoojum={onOpenBoojum} onOpenTask={onOpenTask} />
        <ProjectHistory view={view} onOpenTask={onOpenTask} />
        <ProjectFacts view={view} onOpenTask={onOpenTask} />
      </>}
    </>}
  </section>;
}
