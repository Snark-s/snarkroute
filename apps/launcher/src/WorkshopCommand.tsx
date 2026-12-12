import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Search, X } from "lucide-react";
import { projectTitle, type WorkshopProject } from "./WorkshopProjects";
import { catalogMatches, discoveryMatch, normalizeDiscoverySearch, type CatalogEntry } from "./WorkshopToolsCatalog";

export type WorkshopCommandSection = "today" | "projects" | "tasks" | "secretary" | "tools" | "agents" | "research" | "system";
type CommandItem = { id: string; title: string; description?: string };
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

export function toolSearchIntent(raw: string): string | undefined {
  const text = raw.trim().replace(/[.!?]+$/, "");
  const match = /^(?:найди|покажи|подбери)\s+(?:инструмент(?:ы)?|способ(?:ы)?)\s+(?:для\s+)?(.+)$/iu.exec(text);
  return match?.[1]?.trim();
}

export function WorkshopCommand({ open, onOpenChange, apps = [], projects = [], tasks = [], tools = [], onNavigate, onDraftTask, onOpenApp }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  apps?: CommandApp[];
  projects?: WorkshopProject[];
  tasks?: CommandItem[];
  tools?: CatalogEntry[];
  onNavigate: (section: WorkshopCommandSection, id?: string, query?: string) => void;
  onDraftTask?: (prompt: string) => void;
  onOpenApp?: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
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
  const memory = /^(?:освободи|освободить)\s+(?:оперативную\s+)?память(?:\s|$)/u.test(normalizeDiscoverySearch(term));
  const rows: CommandRow[] = [];
  if (toolQuery) rows.push({
    id: "tool-search", title: "Найти инструменты", description: toolQuery,
    run: () => onNavigate("tools", undefined, toolQuery),
  });
  if (memory) rows.push({
    id: "desktop-memory", title: "Диагностика памяти", description: "Открыть управление ресурсами",
    run: () => onNavigate("system", "desktop-memory"),
  });
  if (term) {
    const matches = <T,>(items: T[], filter: (item: T) => boolean) => items.filter(filter).slice(0, 5);
    for (const project of matches(projects, item => discoveryMatch(term, projectTitle(item), item.path))) {
      rows.push({ id: "project-" + project.id, title: projectTitle(project), description: "Проект", run: () => onNavigate("projects", project.id) });
    }
    for (const task of matches(tasks, item => discoveryMatch(term, item.title, item.id, item.description))) {
      rows.push({ id: "task-" + task.id, title: task.title, description: "Поручение", run: () => onNavigate("tasks", task.id) });
    }
    for (const tool of matches(tools, item => catalogMatches(item, toolQuery || term))) {
      rows.push({ id: "tool-" + tool.id, title: tool.title, description: "Запись каталога", run: () => onNavigate("tools", tool.id) });
    }
    if (onOpenApp) for (const app of matches(apps, item => discoveryMatch(term, item.name, item.id, item.description))) {
      rows.push({ id: "app-" + app.id, title: app.name, description: "Открыть приложение", run: () => onOpenApp(app.id) });
    }
  }
  for (const section of SECTIONS.filter(item => discoveryMatch(term, item.title, item.search))) {
    rows.push({ id: "section-" + section.id, title: section.title, description: "Раздел Мастерской", run: () => onNavigate(section.id) });
  }
  if (term && onDraftTask) {
    rows.push({ id: "prepare", title: "Подготовить поручение", description: term, run: () => onDraftTask(term) });
  }

  const highlighted = Math.min(selected, rows.length - 1);
  function choose(row: CommandRow) {
    setQuery("");
    setSelected(0);
    onOpenChange(false);
    row.run();
  }

  function move(event: KeyboardEvent<HTMLInputElement>) {
    if (!rows.length || event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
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
      <input type="search" ref={field} value={query} onChange={event => { setQuery(event.target.value); setSelected(0); }} onKeyDown={move}
        aria-label="Поиск или текст поручения" placeholder="Раздел, проект, инструмент или поручение" />
    </label>
    {rows.length === 0 && <p role="status">Нет совпадений в загруженных данных.</p>}
    <ol ref={list} className="workshopCommandRows">
      {rows.map((row, index) => <li key={row.id}><button type="button" data-highlighted={index === highlighted} onClick={() => choose(row)}>
        <strong>{row.title}</strong>{row.description && <small>{row.description}</small>}
      </button></li>)}
    </ol>
  </dialog>;
}
