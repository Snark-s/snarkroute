import { useWorkshopResource } from "./workshopActivity";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import { useState } from "react";
import { CheckCircle2, LoaderCircle, RefreshCw } from "lucide-react";
import { DecisionDialogue } from "./DecisionDialogue";
import { TaskDiscussionArchive } from "./TaskDiscussionArchive";

type Question = { id: string; date: string; agent: string; question: string; suggestions: string; answer: string; note: string; closed: boolean };
type Inbox = { questions: Question[]; pending: number; checkedAt: string };

const inboxPath = "/api/system/secretary/questions";
export function useSecretaryInbox(apiBase: string, enabled: boolean) {
  const { revision } = useOwnerSession();
  return useWorkshopResource(apiBase + inboxPath + "@" + revision,
    signal => workshopRequest<Inbox>(apiBase, inboxPath, { signal }, true, 45_000),
    { enabled, interval: 60_000, empty: data => !data.questions.length, changeEvent: "snarkroute:apps-changed" });
}

export function SecretaryPanel({ apiBase, bridgePending = 0 }: { apiBase: string; bridgePending?: number }) {
  const { hasToken } = useOwnerSession();
  const source = useSecretaryInbox(apiBase, hasToken);
  const inbox = source.value;
  const fresh = source.state === "ready" || source.state === "empty";
  const [openHistory, setOpenHistory] = useState<Record<string, boolean>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  async function refresh() {
    if (refreshing) return;
    setRefreshing(true);
    setError("");
    try { await workshopRequest<Inbox>(apiBase, inboxPath + "?refresh=1", undefined, true, 45_000); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { source.refresh(); setRefreshing(false); }
  }

  const pending = inbox?.questions.filter(question => !question.answer && !question.closed) ?? [];
  const archived = inbox?.questions.filter(question => question.answer || question.closed) ?? [];

  return <div className="secretaryWorkspace">
    <header className="secretaryHeader">
      <div><h2>Секретарь</h2><p>Обсуди вопрос, попроси пояснения и проверь источники. Окончательный ответ передаётся агенту после «Принять решение».</p></div>
      <button type="button" className="secretaryButton" onClick={() => void refresh()} disabled={refreshing}>
        {refreshing ? <LoaderCircle className="spin" /> : <RefreshCw />} Обновить
      </button>
    </header>
    {error ? <div className="errorBanner" role="alert">{error}</div> : null}
    <WorkshopDataNotice data={source} />
    {inbox ? <>
      {fresh ? <p className="secretarySummary"><strong>{inbox.pending}</strong> ждут ответа{bridgePending ? <> · ещё <a href="#bridge-panel"><strong>{bridgePending}</strong> ждут решения в «Мосте» ниже</a></> : null}</p> : null}
      {fresh && !pending.length ? <div className="secretaryEmpty"><CheckCircle2 /> Все вопросы разобраны. Новые появятся здесь автоматически.</div> : null}
      {pending.map((question, index) => <article className="secretaryQuestion" key={`${question.id}-${index}`}>
        <div className="secretaryMeta"><strong>№{question.id} · {question.agent || "Агент"}</strong><span>{question.date}</span></div>
        <DecisionDialogue apiBase={apiBase} questionKey={`sheet:${question.id}`} question={question.question} why={question.note} options={question.suggestions} onDecision={() => void refresh()} />
      </article>)}
      <details className="secretaryArchive">
        <summary>Отвеченные и снятые ({archived.length})</summary>
        <div className="secretaryArchiveList">
          {!archived.length ? <p className="secretaryContext">Пока нет отвеченных или снятых вопросов.</p> : null}
          {[...archived].reverse().map((question, index) => <article className="secretaryQuestion" key={`${question.id}-${index}`}>
            <div className="secretaryMeta"><strong>№{question.id} · {question.agent || "Агент"}</strong><span>{question.date}</span></div>
            <h3>{question.question}</h3>
            {question.answer ? <p className="secretaryAnswer"><strong>Твой ответ:</strong> {question.answer}</p> : null}
            {question.note ? <p className="secretaryContext">{question.note}</p> : null}
            <details onToggle={event => { const open = event.currentTarget.open; setOpenHistory(current => ({ ...current, [question.id]: open })); }}><summary>История обсуждения</summary>{openHistory[question.id] ? <DecisionDialogue apiBase={apiBase} questionKey={`sheet:${question.id}`} question={question.question} readOnly /> : null}</details>
          </article>)}
        </div>
      </details>
    </> : null}
    <TaskDiscussionArchive apiBase={apiBase} />
  </div>;
}
