import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { History, Search, Star, X } from "lucide-react";
import { dataFailure, dataMessages, type DataSnapshot } from "./workshopResource";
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
  place?: "local" | "cloud" | "both";
  installed?: boolean | null;
  purposes?: Array<{ purpose: string; models: string[] }>;
  lastUsed?: { at: string; uses: number };
  invoke: string;
};
type ResourceProfile = { samples: number; peakVramMiB: number; peakRamMiB: number; lastObservedAt: string };
type CatalogDetail = CatalogEntry & { details?: { models?: Array<{ id: string; name: string; local: boolean; available: boolean }>; projects?: Array<{ id: string; title: string; tasks: number }>; tools?: string[]; spend?: { calls: number; paidCalls: number; usd: number; unpriced: number }; measuredProfiles?: ResourceProfile[] } };

const CATEGORIES = [
  { label: "Изображения", terms: /изображ|картин|апскейл|фото|image|flux|diffusion|photoshop|\bpsd\b/ },
  { label: "Видео", terms: /видео(?!карт|памят)|video|motion capture|mocap|after effects|kling|монтаж|танец|mp4|апскейл/ },
  { label: "3D", terms: /3d|blender|unreal|mesh|геометри|скульпт|моделирован|превиз|\bstl\b|\bglb\b/ },
  { label: "Векторная графика", terms: /вектор|svg|vector/ },
  { label: "Музыка и звук", terms: /музык|зву[кч]|песн|аудио|audio|music|yue2|караоке/ },
  { label: "Интерактив", terms: /интерактив|браузер|browser|webgl|unreal|\bwasm\b|three\.js/ },
  { label: "Программирование", terms: /программир|правка кода|проверка кода|codex|webgl|исходники/ },
  { label: "Исследования", terms: /исследован|research|анализ|поиск источников|техрадар|база знаний/ },
  { label: "Организация", terms: /организац|делегир|поручени|секретар|приемщик|приемка|почт|письм|расписан|долгие (?:цели|маршруты)|цели|маршруты задач|вопросов к владельцу|реестр идей|цифровых товаров/ },
  { label: "Системные инструменты", terms: /ресурс|резервы|память и видеокарта|диагностик|рантайм|runtime|backup|каталог модел|мост для агентов|локальный bridge|веб-сценари/ },
  { label: "Текст и языковые модели", terms: /текстов|языков|модели: текст|эмбеддинг|\bllm\b|озвуч|: текст;|анализ, текст|текст, анализ/ },
];

const SYNONYMS = [
  ["удалить фон", "удаление фона", "удаления фона", "убрать фон", "вырезать фон", "remove background", "background removal", "rembg"],
  ["векторная графика", "вектор", "svg", "vector"],
  ["трехмерная модель", "3d", "3d model"],
  ["анимация по видео", "захват движения", "mocap", "motion capture"],
  ["озвучка", "озвучить текст", "озвучки текста", "озвучка текста", "синтез речи", "tts", "text to speech"],
  ["повысить разрешение", "увеличить разрешение", "увеличения разрешения", "апскейл", "upscaling", "upscale"],
  ["отредактировать фото", "редактирование фотографий", "правка изображений", "редактирование изображений", "image edit", "image editing"],
  ["создать музыку", "создания музыки", "написать музыку", "генерация музыки", "music generation"],
  ["обработать psd", "редактирования psd", "редактировать psd", "psd/psb"],
  ["визуализация сцены", "превиз", "previs"],
];

const COST_LABELS: Record<CatalogEntry["cost"], string> = {
  local: "Без оплаты, локально", subscription: "Подписка", free: "Бесплатный тариф",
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
  return normalizeDiscoverySearch([entry.id, entry.title, entry.summary, entry.invoke, ...(entry.purposes ?? []).flatMap(item => [item.purpose, ...item.models])].filter(Boolean).join(" "));
}

export function catalogCategories(entry: CatalogEntry): string[] {
  const text = catalogText(entry);
  const categories = CATEGORIES.filter(category => category.terms.test(text)).map(category => category.label);
  if (!categories.length && entry.kind === "agent") categories.push("Организация");
  if (!categories.length && ["service", "executor"].includes(entry.kind)) categories.push("Системные инструменты");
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

/** The place of the work, not its price: a subscription CLI is installed here and still thinks in the cloud. */
export function runsHere(entry: CatalogEntry): boolean {
  return entry.place ? entry.place !== "cloud" : entry.cost === "local";
}
const PLACE_LABELS = { local: "На этом компьютере", cloud: "В облаке", both: "Здесь и в облаке" } as const;
export function installLabel(entry: CatalogEntry): string {
  if (entry.place === "cloud" && entry.installed === undefined) return "Установка не нужна";
  return entry.installed === true ? "Установлен" : entry.installed === false ? "Не найден на компьютере" : "Не проверялась: узнать можно только запуском";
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

/** Opened far down a long list, the card must come into view: otherwise a click looks like nothing happened. */
export function useShown<T extends HTMLElement>(active = true) {
  const ref = useRef<T>(null);
  useEffect(() => { if (active) ref.current?.scrollIntoView({ block: "nearest" }); }, []);
  return ref;
}

/** `recent` is kept for the browsers that already have it; «Недавно использованные» comes from recorded work. */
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
  const [open, setOpen] = useRemembered("tools.open", false);
  const [preferences, setPreferences] = useState(loadPreferences);
  const selected = data.value?.find(entry => entry.id === selectedId);

  useEffect(() => {
    if (search === undefined) return;
    setOpen(true);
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

  const shown = useMemo(() => {
    const favorites = new Set(preferences.favorites);
    const recentOrder = new Map(preferences.recent.map((id, index) => [id, index]));
    const filtered = (data.value ?? []).filter(entry => {
      if (view === "favorites" && !favorites.has(entry.id)) return false;
      if (view === "recent" && !recentOrder.has(entry.id)) return false;
      if (view === "used" && !entry.lastUsed) return false;
      if (localOnly && !runsHere(entry)) return false;
      if (freeOnly && !["local", "free", "none"].includes(entry.cost)) return false;
      if (availableOnly && (!entry.permitted || entry.status.available !== true)) return false;
      if (category && !catalogCategories(entry).includes(category)) return false;
      return catalogMatches(entry, query);
    });
    if (view === "recent") return filtered.sort((left, right) => (recentOrder.get(left.id) ?? 0) - (recentOrder.get(right.id) ?? 0));
    if (view === "used") return filtered.sort((left, right) => right.lastUsed!.at.localeCompare(left.lastUsed!.at));
    return filtered.sort((left, right) => left.title.localeCompare(right.title, "ru-RU"));
  }, [availableOnly, category, data.value, freeOnly, localOnly, preferences, query, view]);

  const relatedImages = !shown.length && SYNONYMS[0].includes(normalizeDiscoverySearch(query)) &&
    (data.value ?? []).some(entry => catalogCategories(entry).includes("Изображения"));

  function toggleFavorite(id: string) {
    setPreferences(current => ({
      ...current, favorites: current.favorites.includes(id) ? current.favorites.filter(favorite => favorite !== id) : [...current.favorites, id],
    }));
  }

  useEffect(() => { if (selectedId) setOpen(true); }, [selectedId]);

  // Right under the clicked tile; above the list only when the filters hide that tile.
  const inspector = selected && <CatalogInspector key={selected.id} entry={selected} active={active} request={active && data.state === "ready" ? request : undefined} onClose={() => onSelect(undefined)} />;

  return <section className="workshopDiscovery" aria-label="Каталог инструментов">
    <button type="button" className="workshopFoldToggle" aria-expanded={open} onClick={() => setOpen(value => !value)}><span aria-hidden="true">{open ? "▾" : "▸"}</span> Справочник: всё, что умеет Мастерская{data.value ? ` · ${data.value.length}` : ""}</button>
    <DiscoveryStatus data={data} onRefresh={onRefresh} />
    {open ? <>
    <p className="workshopDiscoveryMuted">Здесь всё, что могут вызвать агенты: модели, службы и программы, с готовностью и ценой. Открывать программы удобнее карточками ниже.</p>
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
      <button type="button" aria-pressed={view === "used"} onClick={() => setView("used")}>Недавно использованные</button>
      <label><input type="checkbox" checked={localOnly} onChange={event => setLocalOnly(event.target.checked)} /> Локальные</label>
      <label><input type="checkbox" checked={freeOnly} onChange={event => setFreeOnly(event.target.checked)} /> Без оплаты</label>
      <label><input type="checkbox" checked={availableOnly} onChange={event => setAvailableOnly(event.target.checked)} /> Доступные</label>
    </div>
    {!shown.some(entry => entry.id === selected?.id) && inspector}
    {selectedId && !selected && (data.state === "ready" || data.state === "empty") && <p role="status">Запись по этой ссылке отсутствует в каталоге.</p>}
    {(data.state === "ready" || data.state === "empty") && !shown.length && <p className="workshopDiscoveryMuted" role="status">
      {!data.value?.length ? "Каталог пока пуст." : view === "used" && !data.value.some(entry => entry.lastUsed) ? "Записанных запусков нет. Владельцу они видны после входа." : "По выбранным условиям ничего не найдено."}
    </p>}
    {relatedImages && data.state === "ready" && <p className="workshopDiscoveryMuted">
      Отдельного инструмента или модели для удаления фона в каталоге нет. Ближайшее по смыслу — правка изображения по описанию.{" "}
      <button type="button" onClick={() => { setQuery("редактирование изображений"); setCategory(""); }}>Показать правку по описанию</button>{" "}
      <button type="button" onClick={() => { setQuery(""); setCategory("Изображения"); }}>
        Показать инструменты для изображений</button>
    </p>}
    <ul className="workshopDiscoveryGrid">
      {shown.map(entry => <Fragment key={entry.id}><li className="workshopDiscoveryCard">
        <button className="workshopDiscoveryCardTitle" type="button" aria-current={entry.id === selectedId || undefined} aria-expanded={entry.id === selectedId} onClick={() => onSelect(entry.id === selectedId ? undefined : entry.id)}>{entry.title}</button>
        <button className="workshopDiscoveryIcon" type="button" aria-label={preferences.favorites.includes(entry.id) ? "Убрать из избранного" : "В избранное"}
          aria-pressed={preferences.favorites.includes(entry.id)} title={preferences.favorites.includes(entry.id) ? "Убрать из избранного" : "В избранное"} onClick={() => toggleFavorite(entry.id)}>
          <Star size={17} aria-hidden="true" />
        </button>
        <p>{entry.summary}</p>
        <div className="workshopDiscoveryMeta"><span>{catalogReadiness(entry)}</span><span>{COST_LABELS[entry.cost]}</span>
          {view === "used" && entry.lastUsed ? <span>{new Date(entry.lastUsed.at).toLocaleString("ru-RU")}</span> : null}</div>
      </li>{entry.id === selected?.id && <li className="workshopDiscoveryOpen">{inspector}</li>}</Fragment>)}
    </ul>
    </> : null}
  </section>;
}

function CatalogInspector({ entry, active, request, onClose }: { entry: CatalogEntry; active: boolean; request?: WorkshopRequest; onClose: () => void }) {
  const ref = useShown<HTMLElement>(active);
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
  return <article ref={ref} className="workshopDiscoveryInspector" aria-label={entry.title}>
    <header className="workshopDiscoveryToolbar">
      <h3>{entry.title}</h3>
      <button type="button" className="workshopDiscoveryIcon" aria-label="Закрыть карточку" onClick={onClose}><X size={18} aria-hidden="true" /></button>
    </header>
    <p>{entry.summary}</p>
    <dl className="workshopDiscoveryFacts">
      <div><dt>Готовность</dt><dd>{catalogReadiness(entry)}</dd></div>
      <div><dt>Установка</dt><dd>{installLabel(entry)}</dd></div>
      <div><dt>Где работает</dt><dd>{entry.place ? PLACE_LABELS[entry.place] : "Не указано"}</dd></div>
      <div><dt>Зарегистрирован</dt><dd>{entry.status.registered ? "Да" : "Найден сам, не заявлен"}</dd></div>
      <div><dt>Стоимость</dt><dd>{COST_LABELS[entry.cost]}</dd></div>
      <div><dt>Ресурсы</dt><dd>{entry.resources ?? "Требования не указаны"}</dd></div>
      <div><dt>Последняя проверка</dt><dd>{entry.status.checkedAt ? new Date(entry.status.checkedAt).toLocaleString("ru-RU") : "Время неизвестно"}</dd></div>
      {entry.lastUsed ? <div><dt>Последняя работа</dt><dd>{new Date(entry.lastUsed.at).toLocaleString("ru-RU")} · записано {entry.lastUsed.uses}</dd></div> : null}
    </dl>
    {entry.purposes?.length ? <ul>{entry.purposes.map(item => <li key={item.purpose}><strong>{item.purpose}</strong>: {item.models.join(", ")}</li>)}</ul> : null}
    {detail?.models?.length ? <details className="workshopDiscoveryDetails" open={detail.models.length <= 40}>
      <summary>Какие модели · {detail.models.length}</summary>
      <ul>{detail.models.map(model => <li key={model.id}>{model.name}{model.id.startsWith("local_upscale:") ? " · для картинок" : model.id.startsWith("local_video_upscale:") ? " · для видео" : ""}{model.available ? model.local ? " · на этом компьютере" : " · в облаке" : " · сейчас недоступна"}</li>)}</ul>
    </details> : null}
    {detail?.spend?.calls ? <p>Вызовов моделей {detail.spend.calls}, из них платных {detail.spend.paidCalls}{detail.spend.paidCalls ? ` на ${detail.spend.usd.toLocaleString("ru-RU", { maximumFractionDigits: 4 })} USD` : ""}{detail.spend.unpriced ? `; цена не сообщена у ${detail.spend.unpriced}` : ""}.</p> : null}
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
