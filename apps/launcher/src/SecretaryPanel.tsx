import { useWorkshopActive } from "./workshopActivity";
import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, LoaderCircle, RefreshCw } from "lucide-react";
import { ownerHeaders } from "./AgentOpsPanel";
import { DecisionDialogue } from "./DecisionDialogue";
import { TaskDiscussionArchive } from "./TaskDiscussionArchive";

type Question = { id: string; date: string; agent: string; question: string; suggestions: string; answer: string; note: string; closed: boolean };
type Inbox = { questions: Question[]; pending: number; checkedAt: string };

async function request(apiBase: string, path: string, init?: RequestInit): Promise<Inbox> {
  const response = await fetch(`${apiBase}/api/system/secretary/questions${path}`, { ...init, headers: { ...await ownerHeaders(), ...Object.fromEntries(new Headers(init?.headers).entries()) }, signal: AbortSignal.timeout(45_000) });
  const body = await response.json() as Inbox & { ok: boolean; error?: string };
  if (!response.ok || !body.ok) throw new Error(body.error || "Не удалось связаться с реестром Секретаря.");
  return body;
}

export function SecretaryPanel({ apiBase, onPendingChange, bridgePending = 0 }: { apiBase: string; onPendingChange: (pending: number) => void; bridgePending?: number }) {
  const [inbox, setInbox] = useState<Inbox>();
  const [openHistory, setOpenHistory] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  const operation = useRef(false);

  const accept = useCallback((next: Inbox) => { setInbox(next); onPendingChange(next.pending); }, [onPendingChange]);
  const refresh = useCallback(async (fresh = false) => {
    if (operation.current) return;
    operation.current = true;
    if (mounted.current) setRefreshing(true);
    try {
      const next = await request(apiBase, fresh ? "?refresh=1" : "");
      if (mounted.current) { accept(next); setError(""); }
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : "Не удалось обновить вопросы.");
    } finally {
      operation.current = false;
      if (mounted.current) { setLoading(false); setRefreshing(false); }
    }
  }, [apiBase, accept]);

  const viewActive = useWorkshopActive();
  useEffect(() => {
    if (!viewActive) return;
    mounted.current = true;
    void refresh();
    const poll = () => { if (!document.hidden) void refresh(); };
    const timer = window.setInterval(poll, 30_000);
    window.addEventListener("snarkroute:apps-changed", poll);
    return () => { mounted.current = false; window.clearInterval(timer); window.removeEventListener("snarkroute:apps-changed", poll); };
  }, [refresh, viewActive]);

  const pending = inbox?.questions.filter(question => !question.answer && !question.closed) ?? [];
  const archived = inbox?.questions.filter(question => question.answer || question.closed) ?? [];

  return <div className="secretaryWorkspace">
    <header className="secretaryHeader">
      <div><h2>Секретарь</h2><p>Обсуди вопрос, попроси пояснения и проверь источники. Окончательный ответ передаётся агенту после «Принять решение».</p></div>
      <button type="button" className="secretaryButton" onClick={() => void refresh(true)} disabled={refreshing}>
        {refreshing ? <LoaderCircle className="spin" /> : <RefreshCw />} Обновить
      </button>
    </header>
    {error ? <div className="errorBanner" role="alert">{error}</div> : null}
    {loading ? <p className="secretarySummary" role="status"><LoaderCircle className="spin" /> Загружаю вопросы из реестра…</p> : null}
    {inbox ? <>
      <p className="secretarySummary"><strong>{inbox.pending}</strong> ждут ответа{bridgePending ? <> · ещё <a href="#bridge-panel"><strong>{bridgePending}</strong> ждут решения в «Мосте» ниже</a></> : null}</p>
      {!pending.length ? <div className="secretaryEmpty"><CheckCircle2 /> Все вопросы разобраны. Новые появятся здесь автоматически.</div> : null}
      {pending.map((question, index) => <article className="secretaryQuestion" key={`${question.id}-${index}`}>
        <div className="secretaryMeta"><strong>№{question.id} · {question.agent || "Агент"}</strong><span>{question.date}</span></div>
        <DecisionDialogue apiBase={apiBase} questionKey={`sheet:${question.id}`} question={question.question} why={question.note} options={question.suggestions} onDecision={() => void refresh(true)} />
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
