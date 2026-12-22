import { useState } from "react";
import { humanError } from "./workshopResource";
import { useRemembered } from "./remembered";
import { categories, sameQuestions, selectAttention, sourceOf, sources, type AttentionRow, type AttentionView } from "./attention";
import type { useAttention } from "./useAttention";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import { useWorkshopResource } from "./workshopActivity";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import { TaskDiscussionArchive } from "./TaskDiscussionArchive";
import { SecretaryPanel } from "./SecretaryPanel";
import { OwnerQuestionsPanel, agentName } from "./OwnerQuestionsPanel";
import { BridgePanel } from "./BridgePanel";
import "./attention.css";

type Report = { id: string; kind: string; text: string; at: string };
function Reports({ apiBase }: { apiBase: string }) {
  const { revision, hasToken } = useOwnerSession();
  const path = "/api/agent-ops/secretary";
  const feed = useWorkshopResource(apiBase + path + "@" + revision,
    signal => workshopRequest<{ reports: Report[]; digests?: Report[] }>(apiBase, path, { signal }, true, 20_000),
    { enabled: hasToken, interval: 60_000, changeEvent: "snarkroute:agent-ops-changed" });
  const reports = feed.value?.reports ?? [];
  const digest = (r: Report) => ["daily_digest", "evening_digest"].includes(r.kind);
  const digests = feed.value?.digests ?? reports.filter(digest);
  return <section className="attentionReports">
    <h3>Для сведения</h3>
    <WorkshopDataNotice data={feed} />
    {feed.state === "ready" && !digests.length && <p>Утренних и вечерних сводок пока нет.</p>}
    {digests.map(item => <details key={item.id}><summary>
      {item.kind === "daily_digest" ? "Утренняя сводка" : "Вечерняя сводка"} · {new Date(item.at).toLocaleDateString("ru-RU")}
    </summary><p>{item.text}</p></details>)}
    {reports.some(item => !digest(item)) && <details><summary>Последние события</summary>
      {reports.filter(item => !digest(item)).slice(0, 20).map(item =>
        <p key={item.id}>{new Date(item.at).toLocaleString("ru-RU")} · {item.text}</p>)}
    </details>}
  </section>;
}

function Context({ row, taskLink }: { row: AttentionRow; taskLink: (id: string) => string }) {
  return <>
    <div className="attentionMeta">
      {row.targets.map(id => sources[sourceOf(id)]).join(" + ")} · {agentName(row.author)}
      {row.taskId && <> · <a href={taskLink(row.taskId)}>Задача {row.taskId}</a></>}
      {row.projectId && <> · <a href={"#projects?id=" + encodeURIComponent(row.projectId)}>Проект {row.projectId}</a></>}
    </div>
    <h4>{row.title}</h4>
    <p>{row.reason}</p>
    <p className="attentionConsequence">{row.consequence}</p>
  </>;
}

/** One answer to the same question of several tasks. Every question still gets its own decision and receipt. */
function SameAnswer({ apiBase, rows, onDone }: { apiBase: string; rows: AttentionRow[]; onDone: () => void }) {
  const [skip, setSkip] = useState<string[]>([]), [answer, setAnswer] = useState(""), [busy, setBusy] = useState(false), [results, setResults] = useState<string[]>([]);
  const chosen = rows.filter(row => !skip.includes(row.id));
  async function send() {
    setBusy(true); const said: string[] = [];
    for (const row of chosen) {
      try {
        await workshopRequest(apiBase, "/api/agent-ops/secretary/discussions/" + encodeURIComponent(row.discussionKey!) + "/decision", { method: "POST", body: JSON.stringify({ answer: answer.trim(), expectedQuestion: row.reason }) }, true, 60_000);
        said.push(`${row.title}: решение записано`);
      } catch (reason) { said.push(`${row.title}: не записано. ${humanError(reason)}`); }
      setResults([...said]);
    }
    setBusy(false); if (!said.some(text => text.includes("не записано"))) setAnswer(""); onDone();
  }
  return <form className="attentionCard attentionSame" onSubmit={event => { event.preventDefault(); void send(); }}>
    <h4>Один и тот же вопрос · {rows.length}</h4>
    <p>{rows[0]!.reason}</p>
    {rows.map(row => <label key={row.id}><input type="checkbox" checked={!skip.includes(row.id)} disabled={busy} onChange={event => setSkip(event.target.checked ? skip.filter(id => id !== row.id) : [...skip, row.id])} /> {row.title} · {agentName(row.author)}</label>)}
    <textarea aria-label="Общий ответ" rows={2} maxLength={4000} value={answer} disabled={busy} onChange={event => setAnswer(event.target.value)} />
    <div className="attentionTools"><button type="submit" className="secretaryButton" disabled={busy || !answer.trim() || !chosen.length}>{busy ? "Записываю…" : `Ответить на выбранные (${chosen.length})`}</button></div>
    {results.length ? <div role="status">{results.map(text => <p key={text}>{text}</p>)}</div> : null}
  </form>;
}

const openLabel = (r: AttentionRow) => ["grant", "bridge"].includes(sourceOf(r.id)) ? "Проверить запрос" : "Обсудить";

export function TodayAttention({ view, taskLink }: { view: AttentionView & { defer?: (rows: AttentionRow[], ms: number) => void }; taskLink: (id: string) => string }) {
  return <div className="attentionToday">
    <a href="#secretary">Открыть Секретаря ({view.count ?? "—"})</a>
    {view.warnings.length > 0 && <p role="status">Данные неполные · {view.warnings.join(" · ")}</p>}
    {view.deferred > 0 && <p>В том числе отложено на этом устройстве · {view.deferred}</p>}
    {view.rows.filter(r => !r.until).slice(0, 3).map(row => <article key={row.id}>
      <strong>{categories[row.category]}</strong>
      <Context row={row} taskLink={taskLink} />
      <a href={"#secretary?id=" + encodeURIComponent(row.id)}>{openLabel(row)}</a>
      {row.canDefer && view.defer ? <button type="button" className="secretaryButton" onClick={() => view.defer!([row], 3600_000)}>Отложить на час</button> : null}
    </article>)}
  </div>;
}

type Props = { apiBase: string; view: ReturnType<typeof useAttention>; id?: string; select: (id?: string) => void;
  refresh: () => void; taskLink: (id: string) => string };
export function AttentionBoard({ apiBase, view, id, select, refresh, taskLink }: Props) {
  const [filter, setFilter] = useRemembered("attention.filter", "active");
  const [source, setSource] = useRemembered("attention.source", "");
  const [query, setQuery] = useRemembered("attention.query", "");
  const selected = id && view.rows.find(r => r.targets.includes(id));
  const target = selected ? id : undefined;
  const visible = selectAttention(view.rows, filter, source, query);
  const batch = visible.filter(r => r.canDefer && !r.until && sourceOf(r.id) === "task" && r.category === "decision" && r.targets.length === 1);
  const hour = 3600_000;
  return <div className="secretaryWorkspace attentionBoard">
    <header className="secretaryHeader">
      <div><h2>Секретарь · <span data-attention-count="">{view.count ?? "—"}</span></h2>
        <p>Вопросы агентов, реестр и Мост. В общем числе учтены отложенные вопросы. Отсрочка действует в этом браузере.</p></div>
      <button type="button" className="secretaryButton" onClick={refresh}>Обновить источники</button>
    </header>
    {!!view.warnings.length && <div className="attentionWarning" role="status">Итог пока неизвестен. {view.warnings.join(" · ")}</div>}
    {view.localOnly && <p role="status">Не удалось сохранить отсрочку. Она действует до перезагрузки.</p>}
    {id ? <section className="attentionFocus">
      <button type="button" className="secretaryButton" onClick={() => select()}>← К списку вопросов</button>
      {selected ? <>
        <Context row={selected} taskLink={taskLink} />
        {selected.targets.length > 1 && <>
          <p>Один вопрос в нескольких источниках. Решение применяется только к выбранному источнику.</p>
          <div className="attentionTools">{selected.targets.map(t => <button type="button" key={t} className="secretaryButton"
            aria-pressed={t === id} onClick={() => select(t)}>{sources[sourceOf(t)]} · {t.split(":")[1]}</button>)}</div>
        </>}
      </> : <p role="status">{view.count == null ? "Карточка пока недоступна." : "Этого вопроса больше нет среди открытых. Проверь историю решений."}</p>}
    </section> : <>
      <div className="attentionTools">
        <label>Показать<select aria-label="Показать" value={filter} onChange={e => setFilter(e.target.value)}>
          <option value="active">К разбору ({view.rows.length - view.deferred})</option>
          {Object.entries(categories).map(([id, label]) => <option value={id} key={id}>{label}</option>)}
          <option value="deferred">Отложено ({view.deferred})</option>
        </select></label>
        <label>Источник<select aria-label="Источник" value={source} onChange={e => setSource(e.target.value)}>
          <option value="">Все источники</option>
          {Object.entries(sources).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        <input aria-label="Поиск по вопросам" type="search" value={query} maxLength={200} placeholder="Вопрос, агент, проект или ID" onChange={e => setQuery(e.target.value)} />
        {batch.length > 1 && <button type="button" className="secretaryButton" onClick={() => view.defer(batch, hour)}>
          Отложить вопросы задач на час ({batch.length})
        </button>}
      </div>
      {!visible.length && <p role="status">{view.count === 0 ? "Открытых вопросов нет." : "По выбранным условиям доступных вопросов нет."}</p>}
      {sameQuestions(visible).map(rows => <SameAnswer key={rows.map(row => row.id).join()} apiBase={apiBase} rows={rows} onDone={refresh} />)}
      {Object.entries(categories).map(([category, label]) => {
        const group = visible.filter(r => r.category === category);
        return group.length ? <section key={category} className={"attentionGroup " + category}>
          <h3>{label} · {group.length}</h3>
          <div className="attentionGrid">{group.map(row => <article key={row.id} className="attentionCard">
            <Context row={row} taskLink={taskLink} />
            {row.until && <p>Вернётся {new Date(row.until).toLocaleString("ru-RU")}</p>}
            <div className="attentionTools">
              <button type="button" className="secretaryButton primary" onClick={() => select(row.id)}>{openLabel(row)}</button>
              {row.canDefer && <button type="button" className="secretaryButton" onClick={() => view.defer([row], row.until ? 0 : hour)}>
                {row.until ? "Вернуть сейчас" : "Отложить на час"}
              </button>}
            </div>
          </article>)}</div>
        </section> : null;
      })}
    </>}
    <OwnerQuestionsPanel apiBase={apiBase} target={target} />
    {target?.startsWith("bridge:") && <BridgePanel apiBase={apiBase} target={target} />}
    {target?.startsWith("sheet:") && <SecretaryPanel apiBase={apiBase} target={target} />}
    <TaskDiscussionArchive apiBase={apiBase} count={view.count} />
    <Reports apiBase={apiBase} />
    {!id && <><SecretaryPanel apiBase={apiBase} /><BridgePanel apiBase={apiBase} /></>}
  </div>;
}
