import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Search, X } from "lucide-react";
import { projectTitle, type WorkshopProject } from "./WorkshopProjects";
import { catalogMatches, catalogReadiness, discoveryMatch, type CatalogEntry } from "./WorkshopToolsCatalog";
import { commandIntent, toolSearchIntent, nightTask } from "./commandIntent";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import { useWorkshopResource } from "./workshopActivity";
export { toolSearchIntent } from "./commandIntent";

export type WorkshopCommandSection = "today" | "projects" | "tasks" | "secretary" | "tools" | "agents" | "research" | "system";
type CommandItem = { id: string; title: string; description?: string; reason?: string; agentId?: string };
type CommandApp = { id: string; name: string; description?: string };
type CommandRow = CommandItem & { run: () => void };

const SECTIONS: Array<{ id: WorkshopCommandSection; title: string; search: string }> = [
  { id: "today", title: "Сегодня", search: "главная работа результаты" },
  { id: "projects", title: "Проекты", search: "папки библиотека материалы" },
  { id: "tasks", title: "Задачи", search: "поручения очередь ход работы продолжить вчерашнюю задачу" },
  { id: "secretary", title: "Секретарь", search: "вопросы обсуждения сводка" },
  { id: "tools", title: "Инструменты", search: "способ найти каталог" },
  { id: "agents", title: "Агенты", search: "исполнители фабрика бужа джабервок" },
  { id: "research", title: "Исследования", search: "техрадар источники репозитории" },
  { id: "system", title: "Система", search: "память диагностика лимиты резервные копии" },
];

export function WorkshopCommand({ apiBase, open, onOpenChange, apps = [], projects = [], tasks = [], tools = [], onNavigate, onDraftTask, onOpenApp }: {
  apiBase: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  apps?: CommandApp[];
  projects?: WorkshopProject[];
  tasks?: CommandItem[];
  tools?: CatalogEntry[];
  onNavigate: (section: WorkshopCommandSection, id?: string, query?: string) => void;
  onDraftTask?: (prompt: string, project?: WorkshopProject, runWhen?: "computer_free") => void;
  onOpenApp?: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const headingId = useId();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);

  useEffect(() => {
    const shortcut = (event: globalThis.KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.defaultPrevented || event.isComposing) return;
      if (event.code !== "KeyK" && event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      if (!event.repeat) onOpenChange(!open);
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [open, onOpenChange]);

  useEffect(() => {
    const current = dialog.current;
    if (!current) return;
    if (open && !current.open) {
      current.showModal();
      field.current?.focus();
      field.current?.select();
    } else if (!open && current.open) {
      current.close();
    }
  }, [open]);

  const term = query.trim();
  const toolQuery = toolSearchIntent(term);
  const intent = commandIntent(term);
  const history = intent === "yesterday" || intent === "claude";
  const [projectId, setProjectId] = useState("");
  const picked = projectId ? projects.find(project => project.id === projectId) : undefined;
  const { hasToken, revision } = useOwnerSession();
  const day = new Date();
  if (intent === "yesterday") day.setDate(day.getDate() - 1);
  day.setHours(0, 0, 0, 0);
  const until = new Date(day);
  until.setDate(day.getDate() + 1);
  const path = "/api/agent-ops/tasks?" + new URLSearchParams({
    view: "commands", scope: intent ?? "", from: day.toISOString(), until: until.toISOString(),
  });
  type History = { total: number; tasks: { id: string; title: string; changes: string[]; totalFiles: number; at: string }[] };
  const results = useWorkshopResource(apiBase + (history ? path : "command") + "@" + revision,
    signal => workshopRequest<History>(apiBase, path, { signal }, true),
    { enabled: open && history && hasToken, interval: Infinity });
  const prepare = () => onDraftTask?.(term, picked);
  const rows: CommandRow[] = [];
  let hint = "";
  if (toolQuery) rows.push({
    id: "tool-search", title: "Найти инструменты", description: toolQuery,
    run: () => onNavigate("tools", undefined, toolQuery),
  });
  if (intent === "memory") rows.push({
    id: "desktop-memory", title: "Открыть управление памятью", description: "Проверить процессы и прогноз. Освобождение требует выбора в панели.",
    run: () => window.open("/desktop-memory", "_blank", "noopener,noreferrer"),
  });
  if (history) {
    const found = hasToken && results.state === "ready" ? results.value : undefined;
    hint = !hasToken ? "Войдите как владелец для просмотра истории." :
      !found ? (results.state === "loading" || results.state === "idle" ? "Проверяю историю…" : "Не удалось загрузить историю. Откройте «Задачи».") :
      !found.total ? (intent === "claude" ? "Сегодня нет записанных изменений Claude." : "Нет незавершённых поручений, обновлённых вчера.") :
      (intent === "claude" ? "Изменённые файлы за сегодня. " : "Обновлены вчера. Выберите поручение для продолжения. ") +
        "Показано " + found.tasks.length + " из " + found.total + ".";
    for (const task of found?.tasks ?? []) {
      rows.push({ id: "history-" + task.id, title: task.title,
        description: [new Date(task.at).toLocaleString("ru-RU"), ...task.changes, task.totalFiles > task.changes.length ? "Ещё файлов — " + (task.totalFiles - task.changes.length) : ""].filter(Boolean).join(" · "),
        run: () => onNavigate("tasks", task.id) });
    }
  }
  if (intent === "factory") {
    const factory = tools.find(item => item.id === "service:factory");
    hint = factory ? "Проверьте состояние Фабрики и связанные поручения. Причина остановки известна, только если её сообщил источник." : "В загруженном каталоге нет сведений о Фабрике.";
    if (factory) rows.push({ id: "factory", title: factory.title,
      description: [catalogReadiness(factory), factory.status.detail, factory.summary].filter(Boolean).join(" · "),
      run: () => onNavigate("tools", factory.id) });
    for (const task of tasks.filter(t => /фабрик|factory/i.test(t.title + " " + t.agentId)).slice(0, 5)) {
      rows.push({ id: "factory-" + task.id, title: task.title, description: task.reason, run: () => onNavigate("tasks", task.id) });
    }
  }
  if (intent === "night") {
    hint = "В очереди поручение начнётся, когда включится режим «Компьютер свободен». По расписанию это ночь. Исполнителя и модель выберешь ты.";
    rows.push({ id: "night", title: "Подготовить поручение на ночь", description: nightTask(term), run: () => onDraftTask?.(nightTask(term), picked, "computer_free") });
  }
  if (term && !intent) {
    const matches = <T,>(items: T[], filter: (item: T) => boolean) => items.filter(filter).slice(0, 5);
    for (const project of matches(projects, item => discoveryMatch(term, projectTitle(item), item.path))) {
      rows.push({ id: "project-" + project.id, title: projectTitle(project), description: "Проект", run: () => onNavigate("projects", project.id) });
    }
    for (const task of matches(tasks, item => discoveryMatch(term, item.title, item.id, item.description))) {
      rows.push({ id: "task-" + task.id, title: task.title, description: "Поручение", run: () => onNavigate("tasks", task.id) });
    }
    for (const tool of matches(tools, item => catalogMatches(item, toolQuery || term))) {
      rows.push({ id: "tool-" + tool.id, title: tool.title, description: catalogReadiness(tool) + " · " + tool.summary, run: () => onNavigate("tools", tool.id) });
    }
    if (onOpenApp) for (const app of matches(apps, item => discoveryMatch(term, item.name, item.id, item.description))) {
      rows.push({ id: "app-" + app.id, title: app.name, description: "Открыть приложение", run: () => onOpenApp(app.id) });
    }
  }
  for (const section of SECTIONS.filter(item => discoveryMatch(term, item.title, item.search))) {
    rows.push({ id: "section-" + section.id, title: section.title, description: "Раздел Мастерской", run: () => onNavigate(section.id) });
  }
  if (term && onDraftTask && !intent && (!projectId || picked)) {
    const row = { id: "prepare", title: "Подготовить поручение", description: term, run: prepare };
    if (picked) rows.unshift(row); else rows.push(row);
  }
  if (projectId && !picked) {
    hint = "Выбранная папка больше не доступна. Выберите проект заново.";
    rows.length = 0;
  }

  const highlighted = Math.min(selected, rows.length - 1);
  function choose(row: CommandRow) {
    setProjectId("");
    setQuery("");
    setSelected(0);
    onOpenChange(false);
    row.run();
  }

  function move(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!rows.length || event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      choose(rows[highlighted]);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = (highlighted + rows.length + (event.key === "ArrowDown" ? 1 : -1)) % rows.length;
      setSelected(next);
      list.current?.children[next]?.scrollIntoView({ block: "nearest" });
    }
  }

  return <dialog className="workshopCommand" ref={dialog} aria-labelledby={headingId}
    onCancel={event => { event.preventDefault(); onOpenChange(false); }}
    onClick={event => { if (event.target === event.currentTarget) onOpenChange(false); }}>
    <header className="workshopCommandHead">
      <h2 id={headingId}>Командная палитра</h2>
      <button type="button" className="workshopDiscoveryIcon" aria-label="Закрыть палитру" onClick={() => onOpenChange(false)}><X size={17} aria-hidden="true" /></button>
    </header>
    <label className="workshopDiscoverySearch"><Search size={17} aria-hidden="true" />
      <textarea rows={2} role="searchbox" maxLength={12000} ref={field} value={query} onChange={event => { setQuery(event.target.value); setSelected(0); }} onKeyDown={move}
        aria-label="Поиск или текст поручения" placeholder="Раздел, проект, инструмент или поручение" />
    </label>
    {(!intent || intent === "night") && (projects.length > 0 || !!projectId) &&
      <label className="workshopDiscoveryField"><span>Проект поручения</span>
        <select value={projectId} onChange={event => { setProjectId(event.target.value); setSelected(0); }}>
          <option value="">Сохранить выбор черновика</option>
          {projects.map(project => <option key={project.id + project.path} value={project.id}>{projectTitle(project)} · {project.path}</option>)}
        </select>
      </label>}
    {hint && <p className="commandHint" role="status">{hint}</p>}
    {!hint && rows.length === 0 && <p role="status">Нет совпадений в загруженных данных.</p>}
    <ol ref={list} className="workshopCommandRows">
      {rows.map((row, index) => <li key={row.id}><button type="button" data-highlighted={index === highlighted} onClick={() => choose(row)}>
        <strong>{row.title}</strong>{row.description && <small>{row.description}</small>}
      </button></li>)}
    </ol>
  </dialog>;
}
