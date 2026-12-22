import { useEffect, useMemo, useState } from "react";
import { History, Search, Star, X } from "lucide-react";
import { dataFailure, dataMessages, type DataSnapshot } from "./workshopResource";
import { updateShortcuts } from "./shortcuts";
import { useRemembered } from "./remembered";
import "./WorkshopDiscovery.css";

export type DiscoveryData<T> = DataSnapshot<T>;
export type WorkshopRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

export type CatalogEntry = {
  id: string;
  kind: "executor" | "model_group" | "tool_group" | "service" | "agent";
  title: string;
  summary: string;
  status: {
    registered: boolean;
    discovered: boolean | null;
    available: boolean | null;
    verified: { at: string; how: string } | null;
    checkedAt?: string;
    source: string;
    detail?: string;
  };
  permitted: boolean;
  cost: "local" | "subscription" | "free" | "paid_or_unknown" | "mixed" | "none";
  resources?: string;
  invoke: string;
};
type ResourceProfile = { samples: number; peakVramMiB: number; peakRamMiB: number; lastObservedAt: string };
type CatalogDetail = CatalogEntry & { details?: { projects?: Array<{ id: string; title: string; tasks: number }>; tools?: string[]; measuredProfiles?: ResourceProfile[] } };

const CATEGORIES = [
  { label: "Изображения", terms: /изображ|картин|фото|image|flux|diffusion|photoshop|psd/ },
  { label: "Видео", terms: /видео|video|motion capture|mocap|after effects|kling|монтаж/ },
  { label: "3D", terms: /\b3d\b|blender|unreal|mesh|геометри|скульпт|моделирован|превиз|stl|glb/ },
  { label: "Векторная графика", terms: /вектор|\bsvg\b|vector/ },
  { label: "Музыка и звук", terms: /музык|зву[кч]|песн|аудио|audio|music|yue2|караоке/ },
  { label: "Интерактив", terms: /интерактив|браузер|browser|webgl|unreal|\bwasm\b|three\.js/ },
  { label: "Программирование", terms: /программир|code_edit|code_review|codex|инструменты cli/ },
  { label: "Исследования", terms: /исследован|research|analysis|поиск источников|техрадар/ },
  { label: "Организация", terms: /организац|делегир|поручени|секретар|приемщик|проект|почта|расписан/ },
  { label: "Системные инструменты", terms: /ресурс|память|диагностик|рантайм|runtime|backup|каталог модел|диск/ },
];

const SYNONYMS = [
  ["удалить фон", "удаление фона", "удаления фона", "убрать фон", "вырезать фон", "remove background", "background removal", "rembg"],
  ["векторная графика", "вектор", "svg", "vector"],
  ["трехмерная модель", "3d", "3d model"],
  ["анимация по видео", "захват движения", "mocap", "motion capture"],
  ["озвучка", "озвучить текст", "озвучки текста", "озвучка текста", "синтез речи", "tts", "text to speech"],
  ["повысить разрешение", "увеличить разрешение", "увеличения разрешения", "апскейл", "upscaling", "upscale"],
  ["отредактировать фото", "редактирование фотографий", "правка изображений", "image edit", "image editing"],
  ["создать музыку", "создания музыки", "написать музыку", "генерация музыки", "music generation"],
  ["обработать psd", "редактирования psd", "редактировать psd", "psd/psb"],
  ["визуализация сцены", "превиз", "previs"],
];

const COST_LABELS: Record<CatalogEntry["cost"], string> = {
  local: "Локально", subscription: "Подписка", free: "Бесплатный тариф",
  paid_or_unknown: "Платно или цена неизвестна", mixed: "Зависит от запуска", none: "Без оплаты",
};

export function normalizeDiscoverySearch(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("ru-RU").replaceAll("ё", "е").trim().replace(/\s+/g, " ");
}

export function discoveryMatch(query: string, ...fields: Array<string | undefined>): boolean {
  const term = normalizeDiscoverySearch(query);
  const value = normalizeDiscoverySearch(fields.filter(Boolean).join(" "));
  const includes = (phrase: string) => phrase.split(" ").filter(Boolean).every(word => value.includes(word));
  return includes(term) || SYNONYMS.some(group => group.includes(term) && group.some(includes));
}

function catalogText(entry: CatalogEntry) {
  return normalizeDiscoverySearch([entry.id, entry.title, entry.summary, entry.invoke, entry.resources].filter(Boolean).join(" "));
}

export function catalogCategories(entry: CatalogEntry): string[] {
  const text = catalogText(entry);
  const categories = CATEGORIES.filter(category => category.terms.test(text)).map(category => category.label);
  if (!categories.length && entry.kind === "service") categories.push("Системные инструменты");
  return categories;
}

export function catalogMatches(entry: CatalogEntry, query: string): boolean {
  return discoveryMatch(query, catalogText(entry), ...catalogCategories(entry));
}

export function catalogReadiness(entry: CatalogEntry): string {
  if (!entry.permitted) return "Доступ ограничен";
  if (entry.status.available === true) return "Доступен";
  if (entry.status.available === false) return "Сейчас недоступен";
  return "Готовность неизвестна";
}

export function DiscoveryStatus({ data, onRefresh }: { data: DiscoveryData<unknown>; onRefresh?: () => void }) {
  const message = dataMessages[data.state];
  if (!message) return null;
  return <div className="workshopDiscoveryNotice" role="status">
    <span>{message}</span>
    {data.state === "stale" && data.updatedAt !== undefined && <span>Последнее обновление {new Date(data.updatedAt).toLocaleString("ru-RU")}</span>}
    {data.detail && <details><summary>Подробности</summary>{data.detail}</details>}
    {onRefresh && data.detail && <button type="button" onClick={onRefresh}>Обновить</button>}
  </div>;
}

type Preferences = { favorites: string[]; recent: string[] };
const PREFERENCES_KEY = "workshop.tools.preferences.v1";

function loadPreferences(): Preferences {
  const list = (value: unknown) => Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === "string"))] : [];
  try {
    const value = JSON.parse(localStorage.getItem(PREFERENCES_KEY) ?? "{}");
    return { favorites: list(value.favorites), recent: list(value.recent).slice(0, 20) };
  } catch {
    return { favorites: [], recent: [] };
  }
}

export function WorkshopToolsCatalog({ data, selectedId, onSelect, request, onRefresh, active = true, search }: {
  data: DiscoveryData<CatalogEntry[]>;
  selectedId?: string;
  onSelect: (id?: string) => void;
  request?: WorkshopRequest;
  onRefresh?: () => void;
  active?: boolean;
  search?: string;
}) {
  const [query, setQuery] = useRemembered("tools.query", "");
  const [category, setCategory] = useRemembered("tools.category", "");
  const [view, setView] = useRemembered("tools.view", "all");
  const [localOnly, setLocalOnly] = useRemembered("tools.local", false);
  const [freeOnly, setFreeOnly] = useRemembered("tools.free", false);
  const [availableOnly, setAvailableOnly] = useRemembered("tools.available", false);
  const [preferences, setPreferences] = useState(loadPreferences);
  const selected = data.value?.find(entry => entry.id === selectedId);

  useEffect(() => {
    if (search === undefined) return;
    setQuery(search);
    setCategory("");
    setView("all");
    setLocalOnly(false);
    setFreeOnly(false);
    setAvailableOnly(false);
  }, [search]);

  const registeredId = selected?.id;
  useEffect(() => {
    if (!registeredId || !active) return;
    setPreferences(current => current.recent[0] === registeredId ? current : {
      ...current, recent: [registeredId, ...current.recent.filter(id => id !== registeredId)].slice(0, 20),
    });
  }, [registeredId, active]);

  useEffect(() => {
    try { localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences)); } catch { /* Storage may be disabled. */ }
  }, [preferences]);

  useEffect(() => {
    if (!data.value) return;
    const titles = new Map(data.value.map(entry => [entry.id, entry.title]));
    updateShortcuts(state => ({ ...state, tools: preferences.favorites.flatMap(id => titles.has(id) ? [{ id, title: titles.get(id)! }] : []) }));
  }, [data.value, preferences.favorites]);

  const shown = useMemo(() => {
    const favorites = new Set(preferences.favorites);
    const recentOrder = new Map(preferences.recent.map((id, index) => [id, index]));
    const filtered = (data.value ?? []).filter(entry => {
      if (view === "favorites" && !favorites.has(entry.id)) return false;
      if (view === "recent" && !recentOrder.has(entry.id)) return false;
      if (localOnly && entry.cost !== "local") return false;
      if (freeOnly && !["local", "free", "none"].includes(entry.cost)) return false;
      if (availableOnly && (!entry.permitted || entry.status.available !== true)) return false;
      if (category && !catalogCategories(entry).includes(category)) return false;
      return catalogMatches(entry, query);
    });
    if (view === "recent") return filtered.sort((left, right) => (recentOrder.get(left.id) ?? 0) - (recentOrder.get(right.id) ?? 0));
    return filtered.sort((left, right) => left.title.localeCompare(right.title, "ru-RU"));
  }, [availableOnly, category, data.value, freeOnly, localOnly, preferences, query, view]);

  const relatedImages = !shown.length && SYNONYMS[0].includes(normalizeDiscoverySearch(query)) &&
    (data.value ?? []).some(entry => catalogCategories(entry).includes("Изображения"));

  function toggleFavorite(id: string) {
    setPreferences(current => ({
      ...current, favorites: current.favorites.includes(id) ? current.favorites.filter(favorite => favorite !== id) : [...current.favorites, id],
    }));
  }

  return <section className="workshopDiscovery" aria-label="Каталог инструментов">
    <h2>Каталог инструментов</h2>
    <div className="workshopDiscoveryToolbar">
      <label className="workshopDiscoverySearch"><Search size={17} aria-hidden="true" />
        <input type="search" value={query} onChange={event => setQuery(event.target.value)} aria-label="Поиск инструмента" placeholder="Название или назначение" />
      </label>
      <label className="workshopDiscoveryField"><span>Категория</span>
        <select value={category} onChange={event => setCategory(event.target.value)}>
          <option value="">Все категории</option>
          {CATEGORIES.map(item => <option key={item.label}>{item.label}</option>)}
        </select>
      </label>
    </div>
    <div className="workshopDiscoveryToolbar workshopDiscoveryFilters" aria-label="Фильтры инструментов">
      <button type="button" aria-pressed={view === "all"} onClick={() => setView("all")}>Все</button>
      <button type="button" aria-pressed={view === "favorites"} onClick={() => setView("favorites")}><Star size={15} aria-hidden="true" /> Избранное</button>
      <button type="button" aria-pressed={view === "recent"} onClick={() => setView("recent")}><History size={15} aria-hidden="true" /> Недавно открытые</button>
      <label><input type="checkbox" checked={localOnly} onChange={event => setLocalOnly(event.target.checked)} /> Локальные</label>
      <label><input type="checkbox" checked={freeOnly} onChange={event => setFreeOnly(event.target.checked)} /> Без оплаты</label>
      <label><input type="checkbox" checked={availableOnly} onChange={event => setAvailableOnly(event.target.checked)} /> Доступные</label>
    </div>
    <DiscoveryStatus data={data} onRefresh={onRefresh} />
    {selected && <CatalogInspector key={selected.id} entry={selected} request={active && data.state === "ready" ? request : undefined} onClose={() => onSelect(undefined)} />}
    {selectedId && !selected && (data.state === "ready" || data.state === "empty") && <p role="status">Запись по этой ссылке отсутствует в каталоге.</p>}
    {(data.state === "ready" || data.state === "empty") && !shown.length && <p className="workshopDiscoveryMuted" role="status">
      {data.value?.length ? "По выбранным условиям ничего не найдено." : "Каталог пока пуст."}
    </p>}
    {relatedImages && data.state === "ready" && <p className="workshopDiscoveryMuted">
      Удаление фона не подтверждено в текущей выборке.{" "}
      <button type="button" onClick={() => { setQuery(""); setCategory("Изображения"); }}>
        Показать инструменты для изображений</button>
    </p>}
    <ul className="workshopDiscoveryGrid">
      {shown.map(entry => <li className="workshopDiscoveryCard" key={entry.id}>
        <button className="workshopDiscoveryCardTitle" type="button" aria-current={entry.id === selectedId || undefined} onClick={() => onSelect(entry.id)}>{entry.title}</button>
        <button className="workshopDiscoveryIcon" type="button" aria-label={preferences.favorites.includes(entry.id) ? "Убрать из избранного" : "В избранное"}
          aria-pressed={preferences.favorites.includes(entry.id)} title={preferences.favorites.includes(entry.id) ? "Убрать из избранного" : "В избранное"} onClick={() => toggleFavorite(entry.id)}>
          <Star size={17} aria-hidden="true" />
        </button>
        <p>{entry.summary}</p>
        <div className="workshopDiscoveryMeta"><span>{catalogReadiness(entry)}</span><span>{COST_LABELS[entry.cost]}</span></div>
      </li>)}
    </ul>
  </section>;
}

function CatalogInspector({ entry, request, onClose }: { entry: CatalogEntry; request?: WorkshopRequest; onClose: () => void }) {
  const [data, setData] = useState<DiscoveryData<CatalogDetail>>({ state: "idle" });
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    setData({ state: "loading" });
    void request<{ entry: CatalogDetail }>("/api/agent-ops/catalog/" + encodeURIComponent(entry.id), { signal: controller.signal })
      .then(response => {
        if (!controller.signal.aborted) setData({ state: "ready", value: response.entry });
      }, reason => {
        if (!controller.signal.aborted) setData(dataFailure(reason));
      });
    return () => controller.abort();
  }, [entry.id, request, revision]);

  const detail = data.value?.details;
  return <article className="workshopDiscoveryInspector" aria-label={entry.title}>
    <header className="workshopDiscoveryToolbar">
      <h3>{entry.title}</h3>
      <button type="button" className="workshopDiscoveryIcon" aria-label="Закрыть карточку" onClick={onClose}><X size={18} aria-hidden="true" /></button>
    </header>
    <p>{entry.summary}</p>
    <dl className="workshopDiscoveryFacts">
      <div><dt>Готовность</dt><dd>{catalogReadiness(entry)}</dd></div>
      <div><dt>Зарегистрирован</dt><dd>{entry.status.registered ? "Да" : "Не заявлено"}</dd></div>
      <div><dt>Обнаружение</dt><dd>{entry.status.discovered === true ? "Обнаружен" : entry.status.discovered === false ? "Не обнаружен" : "Неизвестно"}</dd></div>
      <div><dt>Стоимость</dt><dd>{COST_LABELS[entry.cost]}</dd></div>
      <div><dt>Ресурсы</dt><dd>{entry.resources ?? "Требования не указаны"}</dd></div>
      <div><dt>Последняя проверка</dt><dd>{entry.status.checkedAt ? new Date(entry.status.checkedAt).toLocaleString("ru-RU") : "Время неизвестно"}</dd></div>
    </dl>
    {entry.status.detail && <p>{entry.status.detail}</p>}
    {entry.status.verified && <p>Подтверждено {new Date(entry.status.verified.at).toLocaleString("ru-RU")} · {entry.status.verified.how}</p>}
    {request && <DiscoveryStatus data={data} onRefresh={() => setRevision(value => value + 1)} />}
    {detail?.projects ? <div className="workshopDiscoveryDetails"><strong>Связанные проекты</strong>
      {detail.projects.length ? <ul>{detail.projects.map(project => <li key={project.id}><a href={"#projects?id=" + encodeURIComponent(project.id)}>{project.title}</a> · поручений {project.tasks}</li>)}</ul>
        : <p>В поручениях с выбранным проектом этот инструмент ещё не работал.</p>}</div> : null}
    <details className="workshopDiscoveryDetails">
      <summary>Вызов и источник сведений</summary>
      {detail?.tools?.length ? <ul>{detail.tools.map(tool => <li key={tool}><code>{tool}</code></li>)}</ul> : <p>{entry.invoke}</p>}
      {detail?.measuredProfiles?.map((profile, index) => <p key={index}>
        Замеры ({profile.samples}) · пик RAM {profile.peakRamMiB} МиБ · пик VRAM {profile.peakVramMiB} МиБ · {new Date(profile.lastObservedAt).toLocaleString("ru-RU")}
      </p>)}
      <p>{entry.status.source}</p>
    </details>
  </article>;
}
