import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowLeft, ExternalLink, Radio, RefreshCw, Search } from "lucide-react";
import type { CapabilityEntry, CatalogReview, Decision, Finding, InventoryTool, Job, Project, Research, Snapshot, Source } from "../../../../server/src/services/tech-radar/types";
import "./TechRadar.css";

type PublicSnapshot = Omit<Snapshot, "sources"> & { sources: Omit<Source, "text">[] };
type PublicResearch = Omit<Research, "snapshot"> & { snapshot: PublicSnapshot };
type PublicProject = Omit<Project, "research"> & { research: PublicResearch[]; researchCount: number };
type PublicJob = Omit<Job, "snapshot"> & { savedSourceCount?: number; snapshot?: PublicSnapshot };
type CatalogResponse = { review?: CatalogReview | null; projects: PublicProject[]; jobs: PublicJob[]; inventory: InventoryTool[]; capabilities: CapabilityEntry[] };
type FeedSource = { id: string; handle: string; kind: "channel" | "comments" | "group"; title: string | null; enabled: boolean; intervalMinutes: number; lastCheckedAt: string | null; lastOkAt?: string | null; lastError: string | null; overflow: { at: string; posts: number[] } | null; stats: { messages: number; github: number; other: number }; lastPoll?: {postsSeen:number;threadsSeen:number;commentsSeen:number;newMessages:number;newLinks:number}|null };
type RabbitView = { pending: number; lastAt?: string; ok?: boolean; error?: string; model?: string; messages?: number; opportunities?: number; tools?: number; notes?: string; nextTryAt?: string; findings: Array<{ url: string; name: string; verdict: "research" | "watch"; why: string; source_url: string; at: string; researched: boolean }> };
type Feeds = { telegram?: FeedSource[]; rabbit?: RabbitView };
type LiveModel = { id: string; label: string; efforts: string[]; defaultEffort?: string; available: boolean; reason?: string; resolvedModel?: string };
type RadarProviderId = "codex-subscription" | "claude-subscription" | "gemini-free";
export type AnalysisModelView = { choice: { provider: RadarProviderId; model: string; effort?: string; updatedAt: string } | null; options: Record<RadarProviderId, { models: LiveModel[]; error?: string }> };
const foldKey = (id: string) => `techRadar.fold.${id}`;
/** A big block the owner can collapse by its title; the choice is remembered per block in this browser. */
export function Fold({ id, title, level = 2, defaultOpen = true, children }: { id: string; title: ReactNode; level?: 2 | 3; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(() => {
    try { const saved = typeof window === "undefined" ? null : window.localStorage.getItem(foldKey(id)); return saved === null ? defaultOpen : saved === "1"; } catch { return defaultOpen; }
  });
  const Heading = level === 2 ? "h2" : "h3";
  return <details className="trFold" open={open} onToggle={e => { const next = e.currentTarget.open; if (next === open) return; setOpen(next); try { window.localStorage.setItem(foldKey(id), next ? "1" : "0"); } catch { /* storage unavailable: keep the choice for this visit only */ } }}>
    <summary className="trFoldTitle"><Heading>{title}</Heading></summary>{children}</details>;
}
const providerName: Record<RadarProviderId, string> = { "codex-subscription": "Codex (подписка ChatGPT)", "claude-subscription": "Claude Code (подписка Claude)", "gemini-free": "Gemini бесплатный (Google может учиться на запросах)" };
/** Which model analyses projects: the owner picks from the live Codex/Claude lists and the free Gemini channel; empty = the old automatic order. */
export function AnalysisModelPanel({ view, busy, onSave }: { view?: AnalysisModelView; busy: boolean; onSave: (choice: { provider: RadarProviderId; model: string; effort?: string } | null) => void }) {
  const [key, setKey] = useState(""); const [effort, setEffort] = useState("");
  useEffect(() => { if (view) { setKey(view.choice ? `${view.choice.provider}|${view.choice.model}` : ""); setEffort(view.choice?.effort ?? ""); } }, [view]);
  if (!view) return null;
  const [provider, model] = key ? key.split("|") as [RadarProviderId, string] : [undefined, undefined];
  const selected = provider ? view.options[provider].models.find(item => item.id === model) : undefined;
  const current = view.choice ? `${providerName[view.choice.provider]} · ${view.options[view.choice.provider].models.find(item => item.id === view.choice!.model)?.label ?? view.choice.model}${view.choice.effort ? ` · ${view.choice.effort}` : ""}` : "автоматически: Codex по умолчанию, при закрытой подписке — Claude, потом бесплатный Gemini";
  return <section className="trModel" aria-label="Модель анализа"><Fold id="model" title="Модель анализа"><p>Сейчас: {current}.</p>
    <div><label>Модель<select aria-label="Модель анализа" value={key} disabled={busy} onChange={e => { setKey(e.target.value); setEffort(""); }}><option value="">Автоматически (как раньше)</option>
      {(Object.keys(view.options) as RadarProviderId[]).map(id => <optgroup key={id} label={`${providerName[id]}${view.options[id].error ? ` — список недоступен: ${view.options[id].error}` : ""}`}>{view.options[id].models.map(item => <option key={item.id} value={`${id}|${item.id}`}>{item.label}{item.resolvedModel ? ` (${item.resolvedModel})` : ""}{item.available ? "" : ` — недоступна${item.reason ? `: ${item.reason}` : ""}`}</option>)}</optgroup>)}</select></label>
    {selected && <label>Уровень рассуждения<select aria-label="Уровень рассуждения" value={effort} disabled={busy} onChange={e => setEffort(e.target.value)}><option value="">по умолчанию модели{selected.defaultEffort ? ` (${selected.defaultEffort})` : ""}</option>{selected.efforts.map(level => <option key={level} value={level}>{level}</option>)}</select></label>}
    <button type="button" disabled={busy} onClick={() => onSave(provider && model ? { provider, model, ...(effort ? { effort } : {}) } : null)}>Сохранить</button></div>
    <small>Выбранной моделью идут все новые исследования. Если её подписка закрыта, исследование ждёт, а не уходит другой модели. У каждого исследования записывается модель, которая реально ответила.</small></Fold></section>;
}
/** Telegram sources and White Rabbit's reading of them, as /api/tech-radar/health reports them. */
export function FeedsPanel({ feeds }: { feeds?: Feeds }) {
  if (!feeds?.telegram?.length && !feeds?.rabbit) return null;
  const rabbit = feeds.rabbit;
  return <section className="trFeeds" aria-label="Telegram и Белый Кролик"><Fold id="feeds" title="Telegram и Белый Кролик">
    <ul>{(feeds.telegram ?? []).map(source => <li key={source.id}><strong>{source.kind === "group" ? "Группа" : source.kind === "comments" ? "Комментарии" : "Канал"} «{source.title ?? source.handle}»</strong> <a href={`https://t.me/${source.handle}`} target="_blank" rel="noreferrer">t.me/{source.handle}</a>
      <span>{!source.enabled ? "выключен" : source.lastError ? `ошибка: ${source.lastError}` : `проверен ${date(source.lastCheckedAt)}, успешно ${date(source.lastOkAt)}, раз в ${Math.round(source.intervalMinutes / 60 * 10) / 10} ч, сообщений ${source.stats.messages}`}</span>{source.lastPoll&&<small>Последний успешный опрос: постов {source.lastPoll.postsSeen}, веток {source.lastPoll.threadsSeen}, комментариев {source.lastPoll.commentsSeen}, новых сообщений {source.lastPoll.newMessages}, ссылок {source.lastPoll.newLinks}</small>}
      {source.overflow && <span className="trWarn">За один проход пришло больше 100 комментариев под постом {source.overflow.posts.join(", ")}: часть могла не попасть, следующая проверка через час.</span>}</li>)}</ul>
    {rabbit && <p className={rabbit.ok === false ? "trWarn" : undefined}>Белый Кролик: {rabbit.pending ? `ждут разбора ${rabbit.pending}. ` : ""}{rabbit.lastAt ? (rabbit.ok ? `последний разбор ${date(rabbit.lastAt)} (${rabbit.model}): сообщений ${rabbit.messages}, опенколлов ${rabbit.opportunities}, инструментов ${rabbit.tools}.` : `не смог разобрать ${date(rabbit.lastAt)}: ${rabbit.error}. Повтор ${date(rabbit.nextTryAt)}.`) : "ещё не разбирал."}</p>}
    {!!rabbit?.findings.length && <ul className="trFindings">{rabbit.findings.map(item => <li key={`${item.at}-${item.url}`}><a href={item.url} target="_blank" rel="noreferrer">{item.name || item.url}</a> <span>{item.verdict === "research" ? (item.researched ? "на исследовании" : "исследовать") : "следить"}</span> — {item.why} <a href={item.source_url} target="_blank" rel="noreferrer">источник</a></li>)}</ul>}
  </Fold></section>;
}
const labels: Record<string, string> = { skip: "Пропустить", watch: "Следить", test: "Испытать", implement: "Внедрить", review_integration: "Рассмотреть внедрение", queued: "В очереди", fetching: "Читаем GitHub", analysing: "Анализируем и сравниваем", completed: "Готово", failed: "Ошибка" };
const evidence = { declared: "Заявлено", documented: "Подтверждено документацией", local_test: "Проверено локально" };
const kinds = { fact: "Сведения источника", claim: "Заявление разработчика", inference: "Интерпретация", unknown: "Неизвестно" };
const date = (value?: string | null) => value ? new Date(value).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" }) : "Неизвестно";
const WORKSHOP_URL = import.meta.env.VITE_WORKSHOP_URL || "http://127.0.0.1:5172/";
const RADAR_ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#12261d"/><circle cx="16" cy="16" r="3" fill="#6ee7a8"/><path d="M9 9a10 10 0 0 0 0 14M23 9a10 10 0 0 1 0 14M5.5 5.5a15 15 0 0 0 0 21M26.5 5.5a15 15 0 0 1 0 21" fill="none" stroke="#6ee7a8" stroke-width="2.2" stroke-linecap="round"/></svg>')}`;
// The buttons only record the owner's decision; none of them installs or runs anything.
const actions = [["skip", "Пропустить"], ["watch", "Следить"], ["test", "Испытать"], ["review_integration", "Рассмотреть внедрение"]] as const;

/** Waiting research first, in the order the queue will actually take it (priority, then arrival); then history, newest first. */
export function queueOrder(jobs: PublicJob[], limit = 12) {
  const waiting = jobs.filter(job => job.status === "queued").sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const rest = [...jobs].reverse().filter(job => job.status !== "queued");
  const seen = new Set<string>();
  return [...waiting, ...rest].filter(job => { if (seen.has(job.projectId)) return false; seen.add(job.projectId); return true; }).slice(0, limit);
}

/** The queue block of the start screen: numbered waiting research in the order the queue takes it, with the note on why it is ordered so. */
export function QueuePanel({ catalog, onSelect }: { catalog?: CatalogResponse; onSelect: (projectId: string) => void }) {
  const queue = useMemo(() => queueOrder(catalog?.jobs ?? []), [catalog]);
  const queuePosition = useMemo(() => new Map(queue.filter(job => job.status === "queued").map((job, index) => [job.id, index + 1])), [queue]);
  return <section className="trQueue" aria-label="Очередь исследований"><Fold id="queue" title="Очередь исследований">{!catalog ? <p>Загружаем каталог…</p> : !queue.length ? <p>Пока пусто. Добавьте первый GitHub-проект.</p> : <div>{queue.map(job => <button key={job.id} type="button" onClick={() => onSelect(job.projectId)} className={`trJob tr-${job.status}`}><strong>{queuePosition.get(job.id) ? `${queuePosition.get(job.id)}. ` : ""}{catalog.projects.find(p => p.id === job.projectId)?.name}</strong><span>{labels[job.status]}</span>{job.priorityNote && <small>Порядок: {job.priorityNote}</small>}<small>{job.error ?? date(job.updatedAt)}</small>{!!job.savedSourceCount && <small>Источников сохранено: {job.savedSourceCount}</small>}</button>)}</div>}</Fold></section>;
}

function preliminaryNotes(project: Pick<PublicProject, "mentions">) {
  return (project.mentions ?? []).slice().reverse().filter(item => item.note?.trim()).map(item => {
    const note = item.note!.trim();
    const rabbit = note.startsWith("Белый Кролик:");
    const link = note.match(/ · (https:\/\/[^\s]+)$/);
    return { ...item, rabbit, text: note.replace(/^Белый Кролик:\s*/, "").replace(/ · https:\/\/[^\s]+$/, ""), url: link?.[1] };
  });
}

/** The intake assessment and any fetched metadata remain available while paid/subscription analysis waits. */
export function ProjectPreview({ project, job }: { project: Pick<PublicProject, "mentions">; job?: PublicJob }) {
  const notes = preliminaryNotes(project);
  const snapshot = job?.snapshot;
  return <section className="trAnalysisSection" aria-label="Предварительные сведения">
    <h3>Что уже известно</h3>
    {notes.map((item, i) => <div className="trFinding" key={i}>
      <small>{item.rabbit ? "Белый Кролик · зачем изучать" : "Комментарий при добавлении"} · {date(item.at)}</small>
      <p>{item.text}</p>
      <small>Источник: {item.url ? <a href={item.url} target="_blank" rel="noreferrer">{item.source}</a> : item.source}</small>
    </div>)}
    {snapshot?.description && <div className="trFinding"><small>Описание автора на GitHub (не проверено)</small><p>{snapshot.description}</p></div>}
    {snapshot && <div className="trMeta"><span>Лицензия по GitHub: {snapshot.license ?? "не указана"}</span><span>Версия: {snapshot.version ?? "не указана"}</span><span>Последнее обновление: {date(snapshot.updatedAt)}</span><small>Локальная совместимость не проверялась.</small></div>}
    {!notes.length && !snapshot?.description && <p>Пока нет содержательного описания. Дождись исследования, прежде чем решать, нужен ли инструмент.</p>}
    {!!snapshot?.sources.length && <details><summary>Сохранённые первоисточники ({snapshot.sources.length})</summary><ul>{snapshot.sources.map(s => <li key={s.id}><a href={s.url} target="_blank" rel="noreferrer">{s.title}</a></li>)}</ul></details>}
    <div className="trRecommendation"><small>Состояние исследования</small><h3>{job?.waiting ? "Исследование отложено" : labels[job?.status ?? "queued"]}</h3>
      {job?.waiting && <><p>{job.waiting.reason}</p><small>Следующая попытка: {date(job.waiting.until)}</small></>}
      {job?.error && job.error !== job.waiting?.reason && <p>{job.error}</p>}
      <p>Это предварительные сведения, а не итог исследования. Требования, сравнение с инструментами Мастерской, риски и план испытания ещё не оценены.</p>
    </div>
  </section>;
}

export function CatalogReviewPanel({ review, projects, busy, onStart, onApply, onSelect }: {review?: CatalogReview | null; projects: Pick<PublicProject,"id"|"name"|"reviewArchive">[]; busy:boolean; onStart:()=>void; onApply:(id:string)=>void; onSelect:(id:string)=>void}) {
  const rows=review?.entries ?? [];
  const labels={keep:"Оставить",archive:"В архив",synthesis:"Синтез",uncertain:"Нужны данные"};
  const status={queued:"В очереди",running:"Сравнивает проекты…",completed:"Готово к применению",failed:"Не удалось выполнить",applied:"Ревизия применена"};
  const archived=rows.filter(r=>r.action==="archive").length;
  const name=(id:string)=>projects.find(p=>p.id===id)?.name ?? id;
  return <section className="trQueue" aria-label="Ревизия каталога"><div className="trCardTitle"><div><h2>Ревизия каталога</h2><p>Сравнить все активные проекты, найти дубли, выбрать сильнейшие альтернативы и предложить новые сочетания инструментов.</p></div><button type="button" disabled={busy || review?.status==="queued" || review?.status==="running" || !projects.some(p=>!p.reviewArchive)} onClick={onStart}><RefreshCw size={14}/> Анализировать каталог</button></div>
  {review && <><p role="status"><strong>{status[review.status]}</strong> · {date(review.updatedAt)} {review.model && <> · {review.model}</>}</p>
  {review.waiting && <p className="trWarn">{review.waiting.reason} · следующая попытка {date(review.waiting.until)}</p>}
  {review.error && <p className="trWarn">{review.error}</p>}
  {rows.length>0&&<><p>Рассмотрено {rows.length} проектов · в архив {archived} · синтезов {rows.filter(r=>r.action==="synthesis").length}. Анализ основан на накопленных данных, а не новой проверке GitHub.</p>
    {(["archive","synthesis","keep","uncertain"] as const).map(kind=>{const group=rows.filter(r=>r.action===kind);return group.length>0&&<details className="trAnalysisSection" key={kind} open={kind==="archive"||kind==="synthesis"}><summary>{labels[kind]} ({group.length})</summary>{group.map(row=><article key={row.projectId} className="trFinding"><button type="button" onClick={()=>onSelect(row.projectId)}>{name(row.projectId)}</button><p>{row.reason}</p>{row.relatedIds.length>0&&<p>Связанные проекты: {row.relatedIds.map(id=>name(id)).join(", ")}</p>}{row.proposal&&<p><strong>Предложение:</strong> {row.proposal}</p>}</article>)}</details>})}
    {review.status==="completed"&&archived>0&&<button type="button" disabled={busy} onClick={()=>onApply(review.id)}>Переместить в архив ({archived})</button>}
    <p className="trMuted">Архив не удаляет исследования. Проекты можно восстановить. Решения владельца, наблюдения и незавершённые исследования защищены.</p></>}
  </>}</section>;
}

export function TechRadar({ apiBase = import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:4317" }: { apiBase?: string }) {
  // Opened from the Workshop: its own tab name and icon, not Living Canvas's.
  useEffect(() => {
    const previous = { title: document.title, icon: document.querySelector<HTMLLinkElement>("link[rel~='icon']")?.href };
    document.title = "Технорадар";
    let link = document.querySelector<HTMLLinkElement>("link[rel~='icon']");
    if (!link) { link = document.createElement("link"); link.rel = "icon"; document.head.appendChild(link); }
    link.type = "image/svg+xml"; link.href = RADAR_ICON;
    return () => { document.title = previous.title; if (previous.icon && link) link.href = previous.icon; };
  }, []);
  const [catalog, setCatalog] = useState<CatalogResponse>();
  const [selectedId, setSelectedId] = useState<string>();
  const [detail, setDetail] = useState<{ project: PublicProject; jobs: PublicJob[] }>();
  const [researchId, setResearchId] = useState<string>();
  const [url, setUrl] = useState(""); const [search, setSearch] = useState(""); const [filter, setFilter] = useState("all");
  const [view, setView] = useState<"projects" | "capabilities">("projects");
  const [feeds, setFeeds] = useState<Feeds>();
  const [analysisModel, setAnalysisModel] = useState<AnalysisModelView>();
  const [note, setNote] = useState(""); const [busy, setBusy] = useState(false); const [error, setError] = useState(""); const [notice, setNotice] = useState(""); const [decisionNotice, setDecisionNotice] = useState("");
  const request = useCallback(async <T,>(path: string, body?: unknown, method = "POST"): Promise<T> => {
    const response = await fetch(`${apiBase}/api/tech-radar${path}`, body === undefined ? { credentials: "include" } : { method, credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) { const data = await response.json().catch(() => ({})); throw new Error(data.error ?? `Технорадар API недоступен (${response.status}). Серверу нужна обновлённая версия кода.`); }
    return response.json();
  }, [apiBase]);
  const refresh = useCallback(async () => {
    setCatalog(await request<CatalogResponse>(""));
    setFeeds(await request<Feeds>("/health").catch(() => undefined));
    if (selectedId) setDetail(await request(`/projects/${selectedId}`));
  }, [request, selectedId]);
  useEffect(() => {
    let alive = true; let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try { if (alive) await refresh(); } catch (e) { if (alive) setError(e instanceof Error ? e.message : "Не удалось загрузить каталог"); }
      if (alive) timer = setTimeout(poll, 3000);
    };
    void poll(); return () => { alive = false; clearTimeout(timer); };
  }, [refresh]);
  async function action(work: () => Promise<void>) { setBusy(true); setError(""); try { await work(); await refresh(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); } }
  async function submit(link = url, repeat = false) {
    await action(async () => {
      const result = await request<{ projectId: string; duplicate: boolean }>("/projects", { url: link, repeat });
      setSelectedId(result.projectId); setResearchId(undefined); setUrl("");
      setNotice(result.duplicate ? "Проект уже в каталоге или очереди. Для нового анализа нажмите «Повторно исследовать»." : "Исследование добавлено в очередь.");
    });
  }
  /** Any links from the owner: GitHub goes to research at once, the rest to White Rabbit. */
  async function submitLinks() {
    await action(async () => {
      const result = await request<{ research: { accepted: Array<{ projectId: string; duplicate: boolean }> }; rabbit: { queued: number; links: string[] } }>("/links", { text: url });
      const research = result.research.accepted;
      if (research.length === 1) { setSelectedId(research[0].projectId); setResearchId(undefined); }
      setUrl("");
      setNotice([research.length ? `На исследование: ${research.length}${research.some(item => item.duplicate) ? " (часть уже в каталоге)" : ""}.` : "", result.rabbit.links.length ? `Белому Кролику на разбор: ${result.rabbit.links.length}${result.rabbit.queued < result.rabbit.links.length ? " (часть уже ждёт)" : ""}.` : ""].filter(Boolean).join(" "));
    });
  }
  useEffect(() => { void request<AnalysisModelView>("/analysis-model").then(setAnalysisModel, () => undefined); }, [request]);
  async function saveAnalysisModel(choice: { provider: RadarProviderId; model: string; effort?: string } | null) {
    await action(async () => { await request("/analysis-model", { choice }, "PUT"); setAnalysisModel(await request<AnalysisModelView>("/analysis-model")); setNotice(choice ? "Модель анализа сохранена: новые исследования пойдут ей." : "Модель анализа: снова автоматически."); });
  }
  function select(id: string) { setView("projects"); setFilter(catalog?.projects.find(p=>p.id===id)?.reviewArchive ? "archived" : "all"); setSelectedId(id); setDetail(undefined); setResearchId(undefined); setNote(""); setNotice(""); setDecisionNotice(""); }
  /** Records the decision; «Испытать» also gets a test task into the shared queue. The answer is shown next to the buttons: the page-top notice is out of sight down here. */
  async function decide(status: Decision) {
    if (!selectedId) return;
    setDecisionNotice("");
    await action(async () => {
      const result = await request<{ task?: { taskId: string; deduplicated: boolean }; taskError?: string }>(`/projects/${selectedId}/decisions`, { status, note }); setNote("");
      setDecisionNotice(status !== "test" ? `Решение «${labels[status]}» записано.`
        : result.task ? `Решение «${labels.test}» записано. ${result.task.deduplicated ? "Задача на испытание по этому исследованию уже в очереди" : "Задача на испытание поставлена в очередь"}: выберите исполнителя и запустите. Агент подготовит стенд и смету и спросит разрешения перед установкой и скачиванием.`
        : `Решение «${labels.test}» записано, но задачу на испытание поставить не удалось: ${result.taskError ?? "очередь не ответила"}. Повторите с комментарием.`);
    });
  }
  const selected = detail && detail.project.id === selectedId ? detail.project : catalog?.projects.find(p => p.id === selectedId);
  const research = selected?.research.find(r => r.id === researchId) ?? selected?.research.at(-1);
  const selectedJob = (detail?.project.id === selectedId ? detail?.jobs : catalog?.jobs?.filter(job => job.projectId === selectedId))?.at(-1);
  const projects = useMemo(() => catalog?.projects.filter(p => {
    const latest = p.research.at(-1); const haystack = `${p.name} ${p.canonicalUrl} ${preliminaryNotes(p).map(item => item.text).join(" ")} ${latest?.analysis.description.text ?? ""} ${latest?.analysis.capabilities.map(c => c.name).join(" ") ?? ""}`.toLocaleLowerCase();
    return haystack.includes(search.toLocaleLowerCase()) && (filter === "archived" ? !!p.reviewArchive : !p.reviewArchive && (filter === "all" || (filter === "new" ? latest?.comparison.some(c => c.newToCatalog) : (p.decisions.at(-1)?.status ?? latest?.recommendation.status) === filter)));
  }) ?? [], [catalog, search, filter]);
  return <main className="techRadar">
    <header className="trHeader"><a href={WORKSHOP_URL} className="trBack"><ArrowLeft size={17} /> В Мастерскую</a><div><h1><Radio size={26} /> Технорадар</h1><p>Коллекционируем возможности мастерской</p></div><span className="trPill">GitHub · анализ по подписке · без установок</span></header>
    <form className="trIntake" onSubmit={e => { e.preventDefault(); void submitLinks(); }}><Fold id="intake" title="Ссылки"><div><textarea id="tr-url" aria-label="Ссылки" required rows={2} value={url} onChange={e => setUrl(e.target.value)} placeholder="https://github.com/owner/project, сайт модели, пост — можно несколько и с комментарием" /><button disabled={busy || !url.trim()}>Исследовать</button></div><small>GitHub-проекты сразу идут на исследование: читаем публичные источники, сравниваем с каталогом, код не выполняется. Остальные ссылки разбирает Белый Кролик: опенколлы — в его список, полезные инструменты — сюда.</small></Fold></form>
    <AnalysisModelPanel view={analysisModel} busy={busy} onSave={choice => void saveAnalysisModel(choice)} />
    <FeedsPanel feeds={feeds} />
    <CatalogReviewPanel review={catalog?.review} projects={catalog?.projects ?? []} busy={busy} onStart={()=>void action(async()=>{await request("/review", {});})} onApply={id=>void action(async()=>{await request(`/review/${id}/apply`, {});setSelectedId(undefined);setDetail(undefined);setFilter("all");})} onSelect={select} />
    {error && <div className="trAlert" role="alert">{error}<button type="button" onClick={() => void action(refresh)}>Обновить</button></div>}
    {notice && <p role="status" className="trNotice">{notice}</p>}
    <QueuePanel catalog={catalog} onSelect={select} />
    <div className="trTabs"><button type="button" aria-pressed={view === "projects"} onClick={() => setView("projects")}>Проекты ({catalog?.projects.filter(p=>!p.reviewArchive).length ?? 0})</button><button type="button" aria-pressed={view === "capabilities"} onClick={() => setView("capabilities")}>Карта возможностей</button></div>
    {view === "capabilities" ? <section className="trMap"><Fold id="map" title="Возможности мастерской"><p>Реестр содержит заявленные функции. Их локальная работоспособность не проверялась. Пустая строка означает отсутствие сведений в каталоге.</p><div className="trMapGrid">{catalog?.capabilities.map(c => <article key={c.id}><h3>{c.name}</h3>{c.providers.length ? c.providers.map(p => <p key={p.id}><strong>{p.name}</strong> · {p.local ? "В реестре мастерской" : "Изученный проект"}<small>{evidence[p.evidence]}</small></p>) : <p className="trMuted">Пока нет подтверждений в каталоге</p>}</article>)}</div></Fold></section> : <div className="trWorkspace">
      <aside className="trCatalog"><Fold id="catalog" title="Каталог проектов"><label className="trSearch"><Search size={16} /><input aria-label="Поиск проектов и возможностей" value={search} onChange={e => setSearch(e.target.value)} placeholder="Название или возможность" /></label><select aria-label="Фильтр решения" value={filter} onChange={e => setFilter(e.target.value)}><option value="all">Активные проекты</option><option value="archived">Архив ({catalog?.projects.filter(p=>p.reviewArchive).length ?? 0})</option><option value="new">Есть новые возможности</option>{actions.map(([s]) => <option key={s} value={s}>{labels[s]}</option>)}</select>{!projects.length && <p>Проекты не найдены.</p>}{projects.map(p => <button className={`trProject ${selectedId === p.id ? "active" : ""}`} key={p.id} type="button" onClick={() => select(p.id)}><strong>{p.name}{p.notification && !p.notification.seen ? " ●" : ""}</strong><span>{p.research.at(-1)?.analysis.description.text ?? preliminaryNotes(p)[0]?.text ?? "Ожидает исследования"}</span><small>{labels[p.decisions.at(-1)?.status ?? p.research.at(-1)?.recommendation.status ?? "queued"]} · исследований: {p.researchCount}</small></button>)}</Fold></aside>
      <section className="trDetail" aria-label="Карточка проекта">{!selected ? <div className="trEmpty"><Radio size={46} /><h2>Что умеет новый инструмент?</h2><p>Добавьте ссылку или выберите проект. Здесь появятся источники, пересечения, новые возможности и план проверки.</p></div> : <>
        <div className="trCardTitle"><div><h2>{selected.name}</h2><a href={selected.canonicalUrl} target="_blank" rel="noreferrer">{selected.canonicalUrl} <ExternalLink size={13} /></a><br /><a href="#tr-decision">Принять решение ↓</a></div><button disabled={busy} type="button" onClick={() => void submit(selected.canonicalUrl, true)}><RefreshCw size={14} /> Повторно исследовать</button></div>
        {selected.reviewArchive && <div className="trNotice"><strong>В архиве</strong><p>{selected.reviewArchive.reason}</p><button disabled={busy} type="button" onClick={()=>void action(async()=>{await request(`/projects/${selected.id}/restore`, {});setFilter("all");})}>Восстановить проект</button></div>}
        {selected.notification && !selected.notification.seen && <div className="trNotice"><strong>Изменения, способные повлиять на решение</strong><ul>{selected.notification.changes.map((c, i) => <li key={i}>{c}</li>)}</ul><button disabled={busy} type="button" onClick={() => void action(async () => { await request(`/projects/${selected.id}/acknowledge`, {}); })}>Отметить просмотренным</button></div>}
        {!research ? <ProjectPreview project={selected} job={selectedJob} /> : <>
          <div className="trMeta"><span>Версия: {research.snapshot.version ?? "Неизвестно / релиз не опубликован"}</span><span>Последний push: {date(research.snapshot.updatedAt)}</span><span>Лицензия кода: {research.snapshot.license ?? "Неизвестно"}</span><span>Исследовано: {date(research.completedAt)}</span></div>
          <FindingView finding={research.analysis.description} sources={research.snapshot.sources} />
          <div className="trRecommendation"><small>Рекомендация агента</small><h3>{labels[research.recommendation.status]}</h3><p>{research.recommendation.reason}</p><small>Ваше решение: <strong>{labels[selected.decisions.at(-1)?.status ?? ""] ?? "Ещё не принято"}</strong></small></div>
          {!!research.upstream?.length && <section className="trAnalysisSection"><Fold id="upstream" level={3} title="Поддержка в установленных инструментах">{research.upstream.map(u=><article key={u.toolId}><strong>{u.name}</strong> · {({supported:"Поддержка заявлена в документации",announced:"Поддержка запланирована",discussed:"Обсуждается",unknown:"Не подтверждена"})[u.status]} · версия upstream: {u.version??"неизвестна"} · проверено {date(u.checkedAt)} {u.error&&<p>Неполная проверка: {u.error}</p>}<p><a href={u.url} target="_blank" rel="noreferrer">Репозиторий</a></p>{u.evidence.map((e,i)=><p key={i}><a href={e.url} target="_blank" rel="noreferrer">{e.title}</a> — {e.quote}</p>)}</article>)}<small>Локальная версия и работоспособность не проверены. Отсутствие упоминания не доказывает отсутствие поддержки.</small></Fold></section>}
          <section className="trAnalysisSection"><Fold id="capabilities" level={3} title="Возможности и пересечения"><p className="trMuted">«Новое» означает отсутствие функции в текущем каталоге. Каталог мастерской пока неполный.</p><div className="trCapabilities">{research.analysis.capabilities.map(c => { const comparison = research.comparison.find(item => item.capabilityId === c.id); return <article key={c.id}><h4>{c.name} {comparison?.newToCatalog && <span className="trPill">Новое для каталога</span>}</h4><small>{evidence[c.evidence]}</small><FindingView finding={c.finding} sources={research.snapshot.sources} />{comparison?.overlaps.map(t => <p key={t.id}>Пересечение: <strong>{t.name}</strong> · {t.local ? "реестр мастерской, готовность не проверена" : "изученный проект"} · {evidence[t.evidence]}</p>)}</article>; })}</div></Fold></section>
          {([ ["Практическая ценность", [research.analysis.practicalValue]], ["Доказательства превосходства", [research.analysis.superiority]], ["Оборудование, платформы и зависимости", research.analysis.requirements], ["Интеграция со SnarkRoute / SnarkBridge и отдельная установка", research.analysis.integration], ["Лицензии кода, весов и коммерческое применение", research.analysis.licensing], ["Зрелость и активность разработки", research.analysis.maturity], ["Ограничения и риски", research.analysis.risks] ] as Array<[string, Finding[]]>).map(([title, findings]) => <details className="trAnalysisSection" key={title} open={title === "Практическая ценность"}><summary>{title}</summary>{findings.map((f, i) => <FindingView key={i} finding={f} sources={research.snapshot.sources} />)}</details>)}
          <details className="trTestPlan"><summary>План проверки</summary><p>{research.analysis.testPlan.goal}</p>{([ ["Шаги", "steps"], ["Критерии успеха", "success"], ["Ресурсы", "resources"], ["Риски", "risks"], ["Изоляция и удаление", "cleanup"] ] as const).map(([title, key]) => <div key={key}><strong>{title}</strong><ol>{research.analysis.testPlan[key].map((s, i) => <li key={i}>{s}</li>)}</ol></div>)}<small>План не запускает установку или генерацию. Эксперимент требует отдельного разрешения.</small></details>
          <details><summary>Источники и границы исследования ({research.snapshot.sources.length})</summary><ul>{research.snapshot.sources.map(s => <li key={s.id}><a href={s.url} target="_blank" rel="noreferrer">{s.title}</a></li>)}</ul>{research.snapshot.warnings.map((w, i) => <p key={i}>{w}</p>)}<small>Модель: {research.model.provider} / {research.model.model}{research.model.requested && research.model.requested !== research.model.model ? ` (выбрано: ${research.model.requested})` : ""}{research.model.effort ? `, рассуждение ${research.model.effort}` : ""}. Стоимость API: {research.model.providerCost}. Используется подписка.</small></details>
        </>}
        {!selected.reviewArchive && <section id="tr-decision" className="trDecision"><Fold id="decision" level={3} title="Ваше решение"><p className="trCurrentDecision">Сейчас: {selected.decisions.at(-1) ? <><strong>{labels[selected.decisions.at(-1)!.status]}</strong> · {date(selected.decisions.at(-1)!.at)}</> : "решение ещё не принято"}</p><label>Комментарий<textarea value={note} onChange={e => setNote(e.target.value)} maxLength={4000} placeholder="Почему принимаем это решение" /></label><div>{actions.map(([status, label]) => { const same = selected.decisions.at(-1)?.status === status && !note.trim(); return <button type="button" key={status} aria-pressed={selected.decisions.at(-1)?.status === status} title={same ? "Это решение уже записано. Добавьте комментарий, чтобы записать его ещё раз." : undefined} disabled={busy || same || ((status === "test" || status === "review_integration") && !research)} onClick={() => void decide(status)}>{label}</button>; })}</div>{decisionNotice && <p role="status" className="trNotice">{decisionNotice}</p>}{selected.testHandoff && <p className="trTestTask">Задача на испытание: <a href={`${WORKSHOP_URL.replace(/\/$/, "")}/agent-ops?task=${encodeURIComponent(selected.testHandoff.taskId)}`} target="_blank" rel="noreferrer">открыть в очереди</a> <small>поставлена {date(selected.testHandoff.at)}</small></p>}<small>«Испытать» ставит в общую очередь задачу на испытание по плану проверки; исполнителя и запуск выбираете вы. До вашего «да» агент только готовит изолированный стенд и смету. Остальные кнопки только записывают решение.</small><label className="trWatch"><input type="checkbox" checked={selected.watch.enabled} disabled={busy} onChange={e => { const enabled = e.target.checked; void action(async () => { await request(`/projects/${selected.id}/watch`, { enabled, intervalDays: selected.watch.intervalDays }, "PATCH"); }); }} /> Периодически проверять проект независимо от рекомендации</label><label>Интервал, дней <select aria-label="Интервал повторной проверки" value={selected.watch.intervalDays} disabled={busy} onChange={e => { const intervalDays = Number(e.target.value); void action(async () => { await request(`/projects/${selected.id}/watch`, { enabled: selected.watch.enabled, intervalDays }, "PATCH"); }); }}>{[1, 7, 14, 30].map(d => <option key={d} value={d}>{d}</option>)}</select></label><small>По умолчанию выключено. Проверка работает при запущенном SnarkRoute; уведомления появляются здесь только при существенных изменениях.</small></Fold></section>}
        <details><summary>История исследований и решений</summary>{selected.research.map(r => <p key={r.id}><button type="button" onClick={() => setResearchId(r.id)}>{date(r.completedAt)} · {labels[r.recommendation.status]}</button>{r.changes.length ? r.changes.join("; ") : " Существенных изменений нет / первое исследование"}</p>)}{selected.decisions.map((d, i) => <p key={i}>{date(d.at)} · <strong>{labels[d.status]}</strong>{d.note ? ` — ${d.note}` : ""}</p>)}</details>
        {detail?.jobs.filter(j => j.status === "failed").map(j => <details key={j.id}><summary>Ошибка исследования {date(j.updatedAt)}</summary><p>{j.error}</p>{j.snapshot?.sources.map(s => <p key={s.id}><a href={s.url} target="_blank" rel="noreferrer">Сохранённый источник: {s.title}</a></p>)}</details>)}
      </>}</section>
    </div>}
  </main>;
}
function FindingView({ finding, sources }: { finding: Finding; sources: Omit<Source, "text">[] }) {
  return <div className="trFinding"><small>{kinds[finding.kind]}</small><p>{finding.text}</p>{finding.citations.length > 0 && <details><summary>Основание в первоисточнике</summary>{finding.citations.map((c, i) => { const source = sources.find(s => s.id === c.sourceId); return <blockquote key={i}><p>{c.quote}</p>{source && <a href={source.url} target="_blank" rel="noreferrer">{source.title}</a>}</blockquote>; })}</details>}</div>;
}
