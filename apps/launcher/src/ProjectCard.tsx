import { useState } from "react";
import type { ProjectCard as Card, ProjectView } from "../../server/src/libraries/project-view";
import { type ProjectLink, projectPayload } from "./projectLinks";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import { useWorkshopResource } from "./workshopActivity";
import { humanError } from "./workshopResource";

export const PROJECT_STATUS: Record<string, string> = { idea: "Замысел", active: "В работе", paused: "На паузе", done: "Завершён", archive: "В архиве" };
export const PROJECT_PRIORITY: Record<string, string> = { low: "Низкий", normal: "Обычный", high: "Высокий", urgent: "Срочный" };
const FIELDS: Record<string, string> = { description: "Описание", status: "Статус", priority: "Приоритет", deadline: "Срок", folders: "Папки", files: "Файлы", apps: "Приложения" };
export const day = (date: string) => new Date(date + "T12:00:00").toLocaleDateString("ru-RU");
/** «осталось 3 дня», counted by calendar days of this computer. */
export function daysLeft(deadline: string, now = new Date()): string {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12), left = Math.round((new Date(deadline + "T12:00:00").getTime() - today.getTime()) / 86_400_000);
  const word = (n: number) => { const a = Math.abs(n) % 100, b = a % 10; return a > 10 && a < 20 ? "дней" : b === 1 ? "день" : b > 1 && b < 5 ? "дня" : "дней"; };
  return left === 0 ? "сегодня" : left > 0 ? `осталось ${left} ${word(left)}` : `прошёл ${-left} ${word(left)} назад`;
}
const change = (item: Card["log"][number]) => {
  const words = item.field === "status" ? PROJECT_STATUS : item.field === "priority" ? PROJECT_PRIORITY : {}, show = (value?: string) => !value ? "пусто" : item.field === "deadline" ? day(value) : words[value] ?? value;
  return `${FIELDS[item.field] ?? item.field}: ${show(item.from)} → ${show(item.to)}`;
};

type App = { id: string; name: string };
export function ProjectCard({ apiBase, link, view, onSaved, onOpenApp }: { apiBase: string; link: ProjectLink; view: ProjectView; onSaved: () => void; onOpenApp?: (id: string) => void }) {
  const card = view.card;
  const [editing, setEditing] = useState(false), [busy, setBusy] = useState(false), [message, setMessage] = useState("");
  const start = () => ({ description: card.description ?? "", status: card.status ?? "", priority: card.priority ?? "", deadline: card.deadline ?? "", folders: (card.folders ?? []).join("\n"), files: (card.files ?? []).join("\n"), apps: card.apps ?? [] });
  const [draft, setDraft] = useState(start);
  const { revision } = useOwnerSession();
  const known = useWorkshopResource(apiBase + "/api/system/apps?card@" + revision, signal => workshopRequest<{ apps: App[] }>(apiBase, "/api/system/apps", { signal }), { enabled: editing || Boolean(card.apps?.length), interval: Infinity });
  const apps = known.value?.apps ?? [];
  const lines = (text: string) => text.split("\n").map(row => row.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
  const act = async (job: () => Promise<unknown>, done: string) => {
    setBusy(true); setMessage("");
    try { await job(); setMessage(done); return true; } catch (reason) { setMessage(humanError(reason)); return false; } finally { setBusy(false); }
  };
  const save = () => act(() => workshopRequest(apiBase, "/api/agent-ops/project-card", { method: "POST", body: JSON.stringify({ ...projectPayload(link), card: { ...draft, folders: lines(draft.folders), files: lines(draft.files) } }) }, true, 30_000), "Карточка сохранена.")
    .then(ok => { if (ok) { setEditing(false); onSaved(); } });
  const folder = (path: string) => act(() => workshopRequest(apiBase, "/api/agent-ops/project-card/open-folder", { method: "POST", body: JSON.stringify({ projectId: link.projectId, folder: path }) }, true, 20_000), "Папка открыта в Проводнике.");
  return <div className="projectCard">
    {editing ? <form className="projectCardForm" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label>Описание<textarea rows={3} maxLength={4000} value={draft.description} disabled={busy} onChange={event => setDraft({ ...draft, description: event.target.value })} /></label>
      <div className="projectFilters">
        <label>Статус <select value={draft.status} disabled={busy} onChange={event => setDraft({ ...draft, status: event.target.value })}><option value="">Не указан</option>{Object.entries(PROJECT_STATUS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
        <label>Приоритет <select value={draft.priority} disabled={busy} onChange={event => setDraft({ ...draft, priority: event.target.value })}><option value="">Не указан</option>{Object.entries(PROJECT_PRIORITY).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
        <label>Срок <input type="date" value={draft.deadline} disabled={busy} onChange={event => setDraft({ ...draft, deadline: event.target.value })} /></label>
      </div>
      <label>Другие папки проекта, по одной на строку<textarea rows={2} value={draft.folders} disabled={busy} placeholder="Полный путь" onChange={event => setDraft({ ...draft, folders: event.target.value })} /></label>
      <label>Отдельные файлы, по одному на строку<textarea rows={2} value={draft.files} disabled={busy} placeholder="Полный путь. Файл останется на своём месте" onChange={event => setDraft({ ...draft, files: event.target.value })} /></label>
      {apps.length ? <fieldset><legend>Приложения проекта</legend>{apps.map(app => <label key={app.id}><input type="checkbox" checked={draft.apps.includes(app.id)} disabled={busy} onChange={event => setDraft({ ...draft, apps: event.target.checked ? [...draft.apps, app.id] : draft.apps.filter(id => id !== app.id) })} /> {app.name}</label>)}</fieldset> : null}
      <div className="projectCardButtons"><button type="submit" className="secretaryButton primary" disabled={busy}>{busy ? "Сохраняю…" : "Сохранить карточку"}</button>
      <button type="button" className="secretaryButton" disabled={busy} onClick={() => { setEditing(false); setMessage(""); }}>Отмена</button></div>
    </form> : <>
      <p>{[card.status && PROJECT_STATUS[card.status], card.priority && `приоритет: ${PROJECT_PRIORITY[card.priority]!.toLowerCase()}`, card.deadline && `срок ${day(card.deadline)}, ${daysLeft(card.deadline)}`].filter(Boolean).join(" · ") || "Статус, приоритет и срок не указаны."}</p>
      {card.folders?.length ? <p>Папки: {card.folders.map(path => <button type="button" key={path} disabled={busy} onClick={() => void folder(path)}>{path}</button>)}</p> : null}
      {card.apps?.length ? <p>Приложения: {card.apps.map(id => <button type="button" key={id} disabled={!onOpenApp} onClick={() => onOpenApp?.(id)}>{apps.find(app => app.id === id)?.name ?? id}</button>)}</p> : null}
      <button type="button" className="secretaryButton" onClick={() => { setDraft(start()); setEditing(true); setMessage(""); }}>Изменить карточку</button>
    </>}
    {message ? <small role="status">{message}</small> : null}
  </div>;
}

const OUTCOME: Record<string, string> = { succeeded: "закончено", failed: "не вышло", cancelled: "остановлено", unknown: "исход неизвестен", running: "идёт сейчас" };
export function ProjectFacts({ view, onOpenTask }: { view: ProjectView; onOpenTask?: (id: string) => void }) {
  const { money } = view, at = (time: string) => new Date(time).toLocaleString("ru-RU");
  const history = [...view.card.log.map(item => ({ at: item.at, text: change(item), who: "карточка" })), ...view.commits.map(item => ({ at: item.at, text: item.title, who: `git · ${item.author} · ${item.id}` }))].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return <>
    <details className="workshopDiscoveryDetails"><summary>Эксперименты и запуски · {view.totalRuns}</summary>
      {!view.runs.length && <p>По поручениям этого проекта запусков ещё не было.</p>}
      {view.runs.length < view.totalRuns && <small>Показаны последние {view.runs.length}.</small>}
      <ul className="projectHistory">{view.runs.map(run => <li key={run.taskId + ":" + run.n}><button type="button" onClick={() => onOpenTask?.(run.taskId)}>{run.title}</button>
        <small>{[at(run.at), `попытка ${run.n}`, run.executor, run.model, OUTCOME[run.outcome] ?? run.outcome, run.minutes !== undefined && `${run.minutes} мин`, run.files > 0 && `файлов ${run.files}`].filter(Boolean).join(" · ")}</small></li>)}</ul></details>
    <details className="workshopDiscoveryDetails"><summary>Исполнители · {view.executors.length}</summary>
      {!view.executors.length && <p>Над проектом ещё никто не работал.</p>}
      <ul className="projectHistory">{view.executors.map(row => <li key={row.executor}><strong>{row.executor}</strong><small>поручений {row.tasks} · попыток {row.attempts} · принято {row.accepted} · последний раз {at(row.lastAt)}</small></li>)}</ul></details>
    <details className="workshopDiscoveryDetails"><summary>Финансы · {money.priced ? `$${money.recordedUsd}` : "расходов не записано"}</summary>
      <p>{money.priced ? `Записано расходов поставщиков: $${money.recordedUsd} за обращений ${money.priced}.` : `Ни одно обращение к моделям по этому проекту не имеет стоимости: попыток ${money.attempts}, все по подписке, бесплатно или локально.`}</p>
      <small>Отдельного лимита у проекта нет. Деньги агентам выделяются одним общим лимитом на период.</small></details>
    <details className="workshopDiscoveryDetails"><summary>История изменений · {history.length}</summary>
      {!history.length && <p>Карточка не менялась, git в папке проекта нет.</p>}
      <ul className="projectHistory">{history.slice(0, 80).map((item, index) => <li key={index}>{item.text}<small>{at(item.at)} · {item.who}</small></li>)}</ul></details>
  </>;
}
