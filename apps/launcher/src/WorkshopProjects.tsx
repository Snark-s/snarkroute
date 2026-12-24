import { Fragment, useEffect, useRef, useState } from "react";
import { useRemembered } from "./remembered";
import { FolderOpen, Image, Plus, Search, X } from "lucide-react";
import { ProjectContext } from "./ProjectContext";
import { projectPreset } from "./projectLinks";
import { PROJECT_PRIORITY, PROJECT_STATUS, day, daysLeft } from "./ProjectCard";
import { useWorkshopResource } from "./workshopActivity";
import { dataFailure } from "./workshopResource";
import { DiscoveryStatus, discoveryMatch, type DiscoveryData, type WorkshopRequest } from "./WorkshopToolsCatalog";

export type WorkshopProject = { id: string; title?: string; name?: string; path: string; coverUrl?: string | null; current?: boolean };
export type ProjectTask = { id: string; title: string; projectId?: string; spec?: { workspace?: string; projectId?: string }; workdir?: string };
type ProjectImage = { id: string; title: string; url: string };
type ProjectsReply = { projects: WorkshopProject[] };

export function projectTitle(project: WorkshopProject) {
  return project.title || project.name || project.path;
}

function normalizedPath(path: string) {
  const normalized = path.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  return /^(?:[A-Za-z]:|\/\/)/.test(normalized) ? normalized.toLowerCase() : normalized;
}

export function projectTasks(project: WorkshopProject, tasks: ProjectTask[], projects: WorkshopProject[] = [project]) {
  const root = normalizedPath(project.path);
  return root ? tasks.filter(task => {
    const id = task.projectId ?? task.spec?.projectId;
    if (id && id !== project.id) return false;
    const path = task.spec?.workspace || task.workdir;
    if (!path) return false;
    const child = normalizedPath(path);
    if (/(?:^|\/)\.\.?($|\/)/.test(child)) return false;
    if (child !== root && !child.startsWith(root + "/")) return false;
    return !projects.some(other => {
      const sub = normalizedPath(other.path);
      return other.id !== project.id && (sub === root || sub.startsWith(root + "/")) && (child === sub || child.startsWith(sub + "/"));
    });
  }) : [];
}

function mediaUrl(apiBase: string, path?: string | null): string | undefined {
  return path?.startsWith("/api/libraries/projects/") ? apiBase.replace(/\/$/, "") + path : undefined;
}

function jsonPost(body: object): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

export function saveProjectCover(request: WorkshopRequest, projectId: string, imageId: string) {
  return request<ProjectsReply>("/api/libraries/projects/" + encodeURIComponent(projectId) + "/cover", jsonPost({ imageId }));
}

export function WorkshopProjects({ apiBase, data, selectedId, onSelect, request, onRefresh, canEdit = false, active = true, onDraftTask, onOpenCanvas, onOpenBoojum, tasks, onOpenTask, onOpenApp }: {
  onOpenApp?: (id: string) => void;
  apiBase: string;
  data: DiscoveryData<WorkshopProject[]>;
  selectedId?: string;
  onSelect: (id?: string) => void;
  request?: WorkshopRequest;
  onRefresh: () => void;
  canEdit?: boolean;
  active?: boolean;
  onDraftTask?: (project: WorkshopProject) => void;
  onOpenCanvas?: () => void;
  onOpenBoojum?: (project: WorkshopProject, file: string) => Promise<void>;
  tasks?: ProjectTask[];
  onOpenTask?: (id: string) => void;
}) {
  const [query, setQuery] = useRemembered("projects.query", "");
  const [status, setStatus] = useRemembered("projects.status", "");
  const cards = useWorkshopResource(apiBase + "/api/agent-ops/project-cards@" + canEdit, signal => request!<{ cards: Record<string, { status?: string; priority?: string; deadline?: string }> }>("/api/agent-ops/project-cards", { signal }),
    { enabled: canEdit && active && Boolean(request), interval: 120_000, changeEvent: "snarkroute:project-cards-changed" }).value?.cards ?? {};
  const [adding, setAdding] = useState(false);
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState("");
  const [actionError, setActionError] = useState<DiscoveryData<never>>({ state: "idle" });
  const [coverNotice, setCoverNotice] = useState("");
  const pending = useRef(false);
  const projects = data.value ?? [];
  const selected = projects.find(project => project.id === selectedId);
  const openedId = active ? selected?.id : undefined, openedTitle = selected && projectTitle(selected);
  const shown = projects.filter(project => discoveryMatch(query, projectTitle(project), project.path) && (!status || (cards[project.id]?.status ?? "none") === status));
  const revealed = useRef<HTMLElement>(null);
  useEffect(() => { if (openedId) revealed.current?.scrollIntoView({ block: "nearest" }); }, [openedId]);
  const editable = canEdit && request && (data.state === "empty" || data.state === "ready") ? request : undefined;

  async function perform(label: string, job: (send: WorkshopRequest) => Promise<void>) {
    if (!editable || pending.current) return;
    pending.current = true;
    setBusy(label);
    setActionError({ state: "idle" });
    setCoverNotice("");
    try {
      await job(editable);
    } catch (reason) {
      setActionError(dataFailure(reason));
    } finally {
      pending.current = false;
      setBusy("");
    }
  }

  function addFolder() {
    const path = folder.trim();
    if (!path) return;
    void perform("add", async send => {
      const result = await send<ProjectsReply>("/api/libraries/projects/add", jsonPost({ path }));
      onSelect(result.projects.find(project => normalizedPath(project.path) === normalizedPath(path))?.id
        ?? result.projects.find(project => project.current)?.id);
      setFolder("");
      setAdding(false);
      onRefresh();
    });
  }

  function chooseFolder() {
    void perform("pick", async send => {
      const result = await send<{ path?: string }>("/api/libraries/projects/pick-folder", { method: "POST" });
      if (result.path) setFolder(result.path);
    });
  }

  function openCanvas(project: WorkshopProject) {
    void perform("canvas", async send => {
      const result = await send<ProjectsReply>("/api/libraries/projects/open", jsonPost({ path: project.path }));
      if (!result.projects.some(item => item.id === project.id && item.current && normalizedPath(item.path) === normalizedPath(project.path))) {
        throw new Error("Живой холст не подтвердил выбранный проект. Обновите список.");
      }
      onRefresh();
      onOpenCanvas?.();
    });
  }

  function openFolder(project: WorkshopProject) {
    void perform("folder", async send => {
      await send("/api/libraries/projects/open-folder", jsonPost({ path: project.path }));
    });
  }

  function chooseCover(project: WorkshopProject, image: ProjectImage) {
    void perform("cover", async send => {
      await saveProjectCover(send, project.id, image.id);
      setCoverNotice(`Обложка проекта «${projectTitle(project)}» обновлена.`);
      onRefresh();
    });
  }

  // What an action answered stays next to its button.
  const notices = <>
    {actionError.state !== "idle" && <DiscoveryStatus data={actionError} />}
    {busy && <p className="workshopDiscoveryMuted" role="status">Выполняется действие…</p>}
    {coverNotice && <p role="status">{coverNotice}</p>}
  </>;
  // Right under the clicked tile; above the list only when the filters hide that tile.
  const inspector = selected && <article key={selected.id} ref={revealed} className="workshopDiscoveryInspector" aria-label={projectTitle(selected)}>
      <header className="workshopDiscoveryToolbar">
        <h3>{projectTitle(selected)}</h3>
        <button type="button" className="workshopDiscoveryIcon" onClick={() => onSelect()} aria-label="Закрыть проект"><X size={18} aria-hidden="true" /></button>
      </header>
      <p className="workshopDiscoveryPath">{selected.path}</p>
      {selected.current && <p className="workshopDiscoveryMeta">Текущий проект Canvas</p>}
      <div className="workshopDiscoveryToolbar">
        {editable && <button type="button" disabled={Boolean(busy)} onClick={() => openFolder(selected)}>Открыть папку</button>}
        {editable && <button type="button" disabled={Boolean(busy)} onClick={() => openCanvas(selected)}>{onOpenCanvas ? "Открыть в Canvas" : "Выбрать проект для Canvas"}</button>}
        {editable && onDraftTask && <button type="button" disabled={Boolean(busy)} onClick={() => onDraftTask(selected)}>Подготовить поручение</button>}
      </div>
      {notices}
      {active && editable && <ProjectContext key={selected.id + selected.path} apiBase={apiBase} link={projectPreset(selected)}
        onOpenTask={onOpenTask} onOpenApp={onOpenApp} onOpenBoojum={onOpenBoojum ? file => void perform("boojum", () => onOpenBoojum(selected, file)) : undefined} />}
      {request && <ProjectMaterials key={selected.id} apiBase={apiBase} project={selected} request={request} active={active}
        onChooseCover={editable ? image => chooseCover(selected, image) : undefined} busy={Boolean(busy)} />}
      {!request && tasks && <details className="workshopDiscoveryDetails">
        <summary>Поручения в папке проекта</summary>
        <RelatedTasks tasks={projectTasks(selected, tasks, projects)} onOpenTask={onOpenTask} />
      </details>}
    </article>;

  return <section className="workshopDiscovery" aria-label="Проекты">
    <h2>Проекты</h2>
    <div className="workshopDiscoveryToolbar">
      <label className="workshopDiscoverySearch"><Search size={17} aria-hidden="true" />
        <input type="search" value={query} onChange={event => setQuery(event.target.value)} aria-label="Поиск проекта" placeholder="Название или папка" />
      </label>
      <label className="workshopDiscoveryField"><span>Статус</span><select value={status} onChange={event => setStatus(event.target.value)}><option value="">Все</option>{Object.entries(PROJECT_STATUS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}<option value="none">Не указан</option></select></label>
      {editable && <button type="button" onClick={() => setAdding(value => !value)} aria-expanded={adding}>Добавить папку</button>}
    </div>
    {adding && editable && <form className="workshopDiscoveryToolbar" onSubmit={event => { event.preventDefault(); addFolder(); }}>
      <label className="workshopDiscoveryField"><span>Папка проекта</span>
        <input required value={folder} onChange={event => setFolder(event.target.value)} placeholder="Полный путь" />
      </label>
      <button type="button" disabled={Boolean(busy)} onClick={chooseFolder}><FolderOpen size={15} aria-hidden="true" /> Выбрать</button>
      <button type="submit" disabled={!folder.trim() || Boolean(busy)}><Plus size={15} aria-hidden="true" /> Добавить</button>
    </form>}
    <DiscoveryStatus data={data} onRefresh={onRefresh} />
    {!selected && notices}
    {!shown.some(project => project.id === selected?.id) && inspector}
    {selectedId && !selected && (data.state === "ready" || data.state === "empty") && <p role="status">Проект по этой ссылке отсутствует в библиотеке.</p>}
    {(data.state === "ready" || data.state === "empty") && !shown.length && <p role="status">{projects.length ? "По запросу ничего не найдено." : "В библиотеке пока нет проектов."}</p>}
    <ul className="workshopDiscoveryGrid">
      {shown.map(project => {
        const cover = mediaUrl(apiBase, project.coverUrl);
        return <Fragment key={project.id}><li className="workshopDiscoveryCard">
          {cover && <img className="workshopDiscoveryCover" src={cover} alt="" loading="lazy" onError={event => { event.currentTarget.style.display = "none"; }} />}
          <button className="workshopDiscoveryCardTitle projectCardButton" type="button"
            aria-current={project.id === selectedId || undefined} aria-expanded={project.id === selectedId} onClick={() => onSelect(project.id === selectedId ? undefined : project.id)}>{projectTitle(project)}</button>
          <p>{project.path}</p>
          {project.current && <span className="workshopDiscoveryMeta">Текущий проект</span>}
          {cards[project.id] && <span className="workshopDiscoveryMeta">{[PROJECT_STATUS[cards[project.id]!.status ?? ""], cards[project.id]!.priority && `приоритет: ${PROJECT_PRIORITY[cards[project.id]!.priority!]!.toLowerCase()}`, cards[project.id]!.deadline && `срок ${day(cards[project.id]!.deadline!)}, ${daysLeft(cards[project.id]!.deadline!)}`].filter(Boolean).join(" · ")}</span>}
        </li>{project.id === selected?.id && <li className="workshopDiscoveryOpen">{inspector}</li>}</Fragment>;
      })}
    </ul>
  </section>;
}

function RelatedTasks({ tasks, onOpenTask }: { tasks: ProjectTask[]; onOpenTask?: (id: string) => void }) {
  if (!tasks.length) return <p className="workshopDiscoveryMuted">В загруженном списке нет поручений с рабочей папкой в этом проекте.</p>;
  return <ul className="workshopDiscoveryList">
    {tasks.map(task => <li key={task.id}>{onOpenTask ? <button type="button" onClick={() => onOpenTask(task.id)}>{task.title}</button> : task.title}</li>)}
  </ul>;
}

function ProjectMaterials({ apiBase, project, request, active, onChooseCover, busy }: {
  apiBase: string;
  project: WorkshopProject;
  request: WorkshopRequest;
  active: boolean;
  onChooseCover?: (image: ProjectImage) => void;
  busy: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [data, setData] = useState<DiscoveryData<ProjectImage[]>>({ state: "idle" });
  const [query, setQuery] = useState("");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!active || !expanded) return;
    const controller = new AbortController();
    setData(current => current.value ? current : { state: "loading" });
    void request<{ images: ProjectImage[] }>("/api/libraries/projects/" + encodeURIComponent(project.id) + "/images", { signal: controller.signal })
      .then(response => {
        if (!controller.signal.aborted) setData({ state: response.images.length ? "ready" : "empty", value: response.images, updatedAt: Date.now() });
      }, reason => {
        if (!controller.signal.aborted) setData(current => {
          const failure = dataFailure(reason);
          return current.value && failure.state !== "unauthorized" && failure.state !== "forbidden"
            ? { ...current, state: "stale", detail: failure.detail } : failure;
        });
      });
    return () => controller.abort();
  }, [expanded, active, project.id, request, revision]);

  const images = data.value?.filter(item => discoveryMatch(query, item.title)) ?? [];
  return <details className="workshopDiscoveryDetails" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>Изображения проекта</summary>
    {expanded && <>
      <DiscoveryStatus data={data} onRefresh={() => setRevision(value => value + 1)} />
      {data.value?.length ? <label className="workshopDiscoverySearch"><Search size={17} aria-hidden="true" />
        <input type="search" value={query} onChange={event => setQuery(event.target.value)} aria-label="Поиск изображения" placeholder="Имя файла" />
      </label> : null}
      {data.state === "empty" && <p>Изображений пока нет.</p>}
      {data.state === "ready" && !images.length && <p>По запросу ничего не найдено.</p>}
      {images.length > 48 && <p className="workshopDiscoveryMuted">Показаны первые 48 совпадений из {images.length}. Уточните запрос.</p>}
      <ul className="workshopDiscoveryGrid">
        {images.slice(0, 48).map(item => {
          const href = mediaUrl(apiBase, item.url);
          return href ? <li key={item.id} className="workshopDiscoveryCard">
            <img src={href} className="workshopDiscoveryCover" alt="" loading="lazy" onError={event => { event.currentTarget.style.display = "none"; }} />
            <a className="workshopDiscoveryImageLink" href={href} target="_blank" rel="noreferrer"><Image size={14} aria-hidden="true" /> {item.title}</a>
            {onChooseCover && <button type="button" disabled={busy || data.state !== "ready"} onClick={() => onChooseCover(item)}
              aria-label={`Сделать обложкой: ${item.title}`}>Сделать обложкой</button>}
          </li> : null;
        })}
      </ul>
    </>}
  </details>;
}
