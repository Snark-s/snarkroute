import { useEffect, useState } from "react";
import type { ProjectView } from "../../server/src/libraries/project-view";
import { type ProjectLink, projectFilePath, projectPayload } from "./projectLinks";
import { useWorkshopActive } from "./workshopActivity";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import { dataFailure, type DataSnapshot } from "./workshopResource";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import "./projectContext.css";

type Props = {
  apiBase: string;
  link: ProjectLink;
  prompt?: string;
  onOpenTask?: (id: string) => void;
  onOpenBoojum?: (file: string) => void;
};
const types = { reference: "Референсы", document: "Документы", media: "Медиа", route: "Маршруты" };
const states: Record<string, string> = {
  paused: "На паузе", running: "В работе", queued: "В очереди", verified: "Принято", blocked: "Заблокировано",
  failed: "Ошибка", cancelled: "Отменено", awaiting_verification: "На проверке", unknown_outcome: "Исход неизвестен",
  waiting_resources: "Ожидает ресурсы", waiting_executor: "Ожидает исполнителя", waiting_window: "Ожидает окно",
};

type Versions = { current: { modified: string; bytes: number }; changed?: boolean; note?: string; versions: Array<{ id: string; at: string; author: string; title: string }> };
function FileActions({ apiBase, link, file }: { apiBase: string; link: ProjectLink; file: string }) {
  const [versions, setVersions] = useState<Versions>(), [message, setMessage] = useState("");
  const send = (action: "show" | "versions") => workshopRequest<Versions>(apiBase, "/api/agent-ops/project-file", { method: "POST", body: JSON.stringify({ ...projectPayload(link), file, action }) }, true, 30_000);
  const run = (job: Promise<unknown>) => { setMessage(""); void job.catch(reason => setMessage(reason instanceof Error ? reason.message : String(reason))); };
  return <>
    <button type="button" onClick={() => run(send("show"))}>Показать в папке</button>
    <button type="button" aria-expanded={Boolean(versions)} onClick={() => versions ? setVersions(undefined) : run(send("versions").then(setVersions))}>Версии</button>
    {message && <small role="alert">{message}</small>}
    {versions && <div className="projectVersions"><small>Сейчас · {new Date(versions.current.modified).toLocaleString("ru-RU")} · {Math.max(1, Math.round(versions.current.bytes / 1024))} КБ{versions.changed ? " · есть несохранённые в git правки" : ""}</small>
      {versions.note && <small>{versions.note}</small>}
      {versions.versions.map(item => <small key={item.id}>{new Date(item.at).toLocaleString("ru-RU")} · {item.title} · {item.author}</small>)}</div>}
  </>;
}

function ProjectFiles({ view, apiBase, link, onOpenBoojum, onOpenTask }: Pick<Props, "apiBase" | "link" | "onOpenBoojum" | "onOpenTask"> & { view: ProjectView }) {
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("");
  const [extension, setExtension] = useState("");
  const files = view.files.filter(row => (!kind || row.kind === kind) && (!extension || row.path.toLowerCase().endsWith("." + extension))
    && row.path.toLowerCase().includes(query.trim().toLowerCase()));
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
    </div>}
    {!files.length && <p>В просмотренных папках нет подходящих файлов.</p>}
    <ul className="projectHistory">{files.map(file => {
      const path = projectFilePath(view.project.path, file.path);
      const related = view.tasks.filter(task => task.files?.includes(file.path));
      return <li key={file.path}>
        <strong>{file.path}</strong><small>{types[file.kind]} · {new Date(file.modified).toLocaleString("ru-RU")}</small>
        {file.kind === "route" && path && onOpenBoojum && <button type="button" onClick={() => onOpenBoojum(file.path)}>Открыть в Boojum</button>}
        <FileActions apiBase={apiBase} link={link} file={file.path} />
        {related.map(task => <button key={task.id} type="button" onClick={() => onOpenTask?.(task.id)}>Изменение · {task.title}</button>)}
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

export function ProjectContext({ apiBase, link, prompt, onOpenTask, onOpenBoojum }: Props) {
  const { projectId, workspace } = link;
  const { revision } = useOwnerSession();
  const active = useWorkshopActive();
  const [retry, setRetry] = useState(0);
  const [data, setData] = useState<DataSnapshot<ProjectView>>({ state: "loading" });
  const preview = prompt !== undefined;
  useEffect(() => {
    if (!active || !projectId || !workspace) return;
    const controller = new AbortController();
    const { signal } = controller;
    setData({ state: "loading" });
    const load = async () => {
      try {
        const { context } = await workshopRequest<{ context: ProjectView }>(apiBase, "/api/agent-ops/project-context", {
          method: "POST", signal, body: JSON.stringify({ ...projectPayload({ projectId, workspace }), prompt }),
        }, true);
        if (context.project.id !== projectId) throw new Error("Проект изменился. Выберите его заново.");
        if (!signal.aborted) setData({ state: "ready", value: context });
      } catch (reason) { if (!signal.aborted) setData(dataFailure(reason)); }
    };
    const timer = setTimeout(() => void load(), preview ? 350 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [active, apiBase, projectId, workspace, revision, prompt, preview, retry]);

  const view = data.state === "ready" && data.value?.project.id === projectId ? data.value : undefined;
  return <section className="projectContext" aria-label={preview ? "Контекст поручения" : "Контекст проекта"}>
    <div className="workshopDiscoveryToolbar">
      <strong>{preview ? "Сведения для исполнителя" : "Контекст проекта"}</strong>
      <button type="button" className="secretaryButton" disabled={data.state === "loading"} onClick={() => setRetry(n => n + 1)}>Обновить сведения</button>
    </div>
    <WorkshopDataNotice data={data} />
    {view && <>
      {view.warnings.map(message => <p role="status" className="projectWarning" key={message}>{message}</p>)}
      {preview ? <>
        <small>Перед сохранением Мастерская заново проверит источники. Готовый текст можно проверить в поручении до запуска.</small>
        <pre>{view.prompt}</pre>
      </> : <>
        <dl>{view.entries.filter(item => !item.taskId && item.source !== "Файлы проекта").map(item =>
          <div key={item.source}><dt>{item.label}</dt><dd>{item.text}<small>{item.source}</small></dd></div>)}</dl>
        {view.entries.filter(item => item.label === "Заметка агента").map(item =>
          <p key={item.source}>Заметка агента · {item.text} <small>{item.source}</small></p>)}
        <ProjectFiles view={view} apiBase={apiBase} link={link} onOpenBoojum={onOpenBoojum} onOpenTask={onOpenTask} />
        <ProjectHistory view={view} onOpenTask={onOpenTask} />
      </>}
    </>}
  </section>;
}
