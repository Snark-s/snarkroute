import { useWorkshopActive, usePanelPolling } from "./workshopActivity";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { LoaderCircle, Send } from "lucide-react";
import { workshopRequest } from "./ownerSession";
import { WorkshopHttpError, humanError } from "./workshopResource";
import { SecretaryMarkdown } from "./SecretaryMarkdown";

type Brief = { required: string; why: string; options: string[]; recommendation: string; issues?: Array<{ id: string; title: string; why: string; options: string[]; recommendation: string }> };
type Discussion = { key: string; question: { question: string }; taskId?: string; agentId?: string; brief?: Brief; partAnswers?: Record<string, string>; messages: Array<{ id: string; role: string; text: string; at: string; agentId?: string }>; turns: Array<{ id: string; requestKey: string; text: string; status: string; detail?: string; error?: string }>; sources: Array<{ id: string; title: string; url?: string; text?: string; error?: string; checkedAt: string }>; decision?: { id: string; answer: string; by: string; at: string; delivery: string; error?: string } };
type Draft = { text: string; answer: string; requestKey: string; kind?: "message" | "autonomy"; askAgent?: boolean; parts?: Record<string, string> };
const names: Record<string, string> = { owner: "Ты", secretary: "Секретарь", agent: "Ответственный агент", system: "Состояние" };
const unfinished = (d?: Discussion) => d?.turns.some(t => !["completed", "error"].includes(t.status)) ?? false;

export function DecisionDialogue({ apiBase, questionKey, question, why = "", options = "", onDecision, decisionExtras, readOnly = false, discussOnly = false }: { discussOnly?: boolean; apiBase: string; questionKey: string; question: string; why?: string; options?: string; onDecision?: () => void; decisionExtras?: ReactNode; readOnly?: boolean }) {
  const storageKey = `snarkroute:secretary:draft:${questionKey}`;
  const [draft, setDraft] = useState<Draft>(() => { try { return { text: "", answer: "", requestKey: "", ...JSON.parse(localStorage.getItem(storageKey) ?? "{}") }; } catch { return { text: "", answer: "", requestKey: "" }; } });
  const [discussion, setDiscussion] = useState<Discussion>(), [mode, setMode] = useState<"discussion" | "decision">("discussion");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const alive = useRef(true), mutation = useRef(false), version = useRef(0), notified = useRef("");
  useEffect(() => { try { localStorage.setItem(storageKey, JSON.stringify(draft)); } catch { /* The server transcript does not depend on browser storage. */ } }, [draft, storageKey]);
  const call = useCallback(async (path = "", body?: unknown): Promise<Discussion> => {
    const url = "/api/agent-ops/secretary/discussions/" + encodeURIComponent(questionKey) + path;
    const data = await workshopRequest<{ discussion: Discussion }>(apiBase, url,
      body ? { method: "POST", body: JSON.stringify(body) } : undefined, true, 60_000);
    return data.discussion;
  }, [apiBase, questionKey]);
  const load = useCallback(async () => {
    if (mutation.current) return;
    const current = ++version.current;
    try { const d = await call(); if (alive.current && current === version.current && !mutation.current) { setDiscussion(d); setError(""); } }
    catch (reason) {
      if (alive.current && current === version.current) {
        setDiscussion(undefined);
        setError(humanError(reason));
      }
    }
  }, [call]);
  const pollingActive = useWorkshopActive();
  useEffect(() => { if (!pollingActive) return; alive.current = true; return () => { alive.current = false; }; }, [load, pollingActive]);
  usePanelPolling(load, unfinished(discussion) ? 3000 : 20_000, true, undefined, questionKey);
  useEffect(() => { if (!readOnly && discussion?.decision && discussion.decision.id !== notified.current) { notified.current = discussion.decision.id; onDecision?.(); } }, [discussion?.decision, onDecision, readOnly]);
  async function act(path: string, body: unknown, sent?: { requestKey: string }) {
    if (mutation.current) return;
    mutation.current = true; version.current++; setBusy(true); setError("");
    try {
      const next = await call(path, body);
      if (!alive.current) return;
      setDiscussion(next);
      if (sent && next.turns.some(t => t.requestKey === sent.requestKey)) setDraft(d => ({ ...d, text: "", requestKey: "", kind: undefined, askAgent: undefined }));
      if (next.decision) setDraft(d => ({ ...d, answer: "" }));
    } catch (reason) {
      if (alive.current) {
        if (reason instanceof WorkshopHttpError && [401, 403, 409].includes(reason.status)) setDiscussion(undefined);
        setError(humanError(reason));
      }
    }
    finally { mutation.current = false; setBusy(false); }
  }
  function send(kind: "message" | "autonomy" = "message", askAgent = false) {
    const value = kind === "autonomy" ? "Реши сама: изучи контекст, оцени риски и действующие полномочия, обоснуй решение." : draft.text.trim();
    if (!value) return;
    const requestKey = draft.requestKey && draft.kind === kind && Boolean(draft.askAgent) === askAgent ? draft.requestKey : crypto.randomUUID();
    const next = { ...draft, text: value, requestKey, kind, askAgent }; setDraft(next);
    // Save the request key before fetch: a lost response or page reload may safely resend it.
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* optional browser draft */ }
    void act("/messages", { text: value, requestKey, kind, askAgent }, { requestKey });
  }
  if (!discussion) return <div className="decisionDialogue">
    {error ? <><p role="alert">{error}</p>
      <button type="button" className="secretaryButton" onClick={() => void load()}>Повторить загрузку обсуждения</button>
    </> : <p role="status">Загружаю обсуждение…</p>}
  </div>;
  // A permission request is shown by its own number; the server hides secrets in its text.
  if (!readOnly && !discussOnly && discussion.question.question !== question)
    return <p role="alert">Обсуждение относится к другому вопросу. Обнови источники.</p>;
  const final = discussion?.decision, waiting = unfinished(discussion), brief = discussion?.brief;
  return <div className="decisionDialogue">
    {!readOnly ? <div className="secretaryBrief">
      <h3><span>Что требуется</span>{brief?.required || (question.length > 260 ? `${question.slice(0, 257)}…` : question)}</h3>
      {brief?.why || why ? <div><b>Почему возник вопрос</b><SecretaryMarkdown text={brief?.why || why} /></div> : null}
      {brief?.options.length || options ? <div><b>Варианты</b>{brief?.options.length ? <ul>{brief.options.map((option, i) => <li key={i}><SecretaryMarkdown text={option} /></li>)}</ul> : <SecretaryMarkdown text={options} />}</div> : null}
      <div><b>Рекомендация Секретаря</b><SecretaryMarkdown text={brief?.recommendation || (discussOnly ? "Пока не сформирована. Можно спросить Секретаря, чем рискуешь, до того как разрешать." : "Пока не сформирована. Можно сразу принять решение или попросить Секретаря изучить вопрос.")} /></div>
      <details><summary>Подробности и исходный вопрос</summary><SecretaryMarkdown text={question} />{discussion?.taskId ? <p>Исходная задача: {discussion.taskId}</p> : null}</details>
    </div> : null}
    <div className="dialogueTabs" role="tablist" aria-label="Режим карточки">
      <button type="button" role="tab" aria-selected={mode === "discussion"} onClick={() => setMode("discussion")}>Обсуждение{discussion?.messages.length ? ` (${discussion.messages.length})` : ""}</button>
      {discussOnly ? null : <button type="button" role="tab" aria-selected={mode === "decision"} onClick={() => setMode("decision")}>Решение</button>}
    </div>
    {error ? <div className="errorBanner" role="alert">{error}</div> : null}
    {mode === "discussion" ? <div role="tabpanel">
      <details className="dialogueHistory" open><summary>Переписка · {discussion?.messages.length ?? 0}</summary>
        <div className="dialogueMessages" aria-live="polite" aria-relevant="additions text">
          {!discussion?.messages.length ? <p className="secretaryContext">Здесь можно уточнить смысл, проверить условия и обсудить последствия. {discussOnly ? "Разрешение даёт только кнопка в карточке запроса." : "Решение фиксируется отдельной кнопкой."}</p> : null}
          {discussion?.messages.map(message => <article key={message.id} className={`dialogueMessage ${message.role}`}><header><strong>{names[message.role] ?? message.role}</strong><time dateTime={message.at}>{new Date(message.at).toLocaleString("ru-RU")}</time></header><SecretaryMarkdown text={message.text} /></article>)}
        </div>
      </details>
      {discussion?.turns.filter(t => !["completed"].includes(t.status)).slice(-1).map(turn => <div key={turn.id} className={turn.status === "error" ? "errorBanner" : "secretaryContext"} role="status">{turn.status === "error" ? <>{turn.error}{!readOnly && !final ? <button className="secretaryButton" type="button" onClick={() => setDraft(d => ({ ...d, text: turn.text, requestKey: "", kind: undefined, askAgent: undefined }))}>Повторить запрос</button> : null}</> : <><LoaderCircle className="spin" /> {turn.detail || "Изучаю контекст…"}</>}</div>)}
      {!readOnly && !final ? <form className="secretaryForm" onSubmit={event => { event.preventDefault(); send(); }}>
        <label htmlFor={`discussion-${questionKey}`}>Сообщение Секретарю</label>
        <textarea id={`discussion-${questionKey}`} rows={3} maxLength={10_000} placeholder="Объясни, пожалуйста, что означает это условие и какие у него последствия…" value={draft.text} disabled={busy} onChange={event => setDraft(d => ({ ...d, text: event.target.value, requestKey: "", kind: undefined, askAgent: undefined }))} />
        <div className="dialogueActions"><button className="secretaryButton primary" type="submit" disabled={busy || waiting || !draft.text.trim()}>{busy ? <LoaderCircle className="spin" /> : <Send />} Отправить сообщение</button>
          <button className="secretaryButton" type="button" disabled={busy || waiting || !draft.text.trim()} onClick={() => send("message", true)}>Уточнить у автора</button>
          {!discussOnly && !questionKey.startsWith("goal:") && <button className="secretaryButton" type="button" disabled={busy || waiting} onClick={() => send("autonomy")}>Реши сама</button>}</div>
      </form> : null}
      {discussion?.sources.length ? <details className="dialogueSources"><summary>Источники ({discussion.sources.length})</summary>{discussion.sources.map(source => <details key={source.id}><summary>{source.url ? <a href={/^(https?:\/\/|\/api\/)/i.test(source.url) ? source.url : undefined} target="_blank" rel="noopener noreferrer">{source.title}</a> : source.title}</summary>{source.error ? <p className="secretaryContext">Не прочитан: {source.error}</p> : <SecretaryMarkdown text={source.text ?? ""} />}<small>Проверено: {new Date(source.checkedAt).toLocaleString("ru-RU")}</small></details>)}</details> : null}
    </div> : <div role="tabpanel">
      {final ? <div className="secretaryAnswer"><SecretaryMarkdown text={final.answer} /><p>{final.by === "owner" ? "Решение владельца" : `Решение: ${final.by}`} · {new Date(final.at).toLocaleString("ru-RU")}</p><p>{final.delivery === "delivered" ? "Сохранено; передано в существующий канал исполнителя." : "Решение сохранено; передача ожидает подтверждения."}</p>{final.error ? <p role="status">{final.error}</p> : null}</div> : !readOnly ? <form className="secretaryForm" onSubmit={event => { event.preventDefault(); void act("/decision", { answer: draft.answer, expectedQuestion: question }); }}>
        <p className="secretaryContext">Только «Принять решение» запишет окончательный ответ и передаст его исполнителю.</p>
        {brief?.issues?.map(issue => <article className="secretaryQuestion" key={issue.id}><h4>{issue.title}</h4><SecretaryMarkdown text={issue.why} /><ul>{issue.options.map((option, i) => <li key={i}>{option}</li>)}</ul><SecretaryMarkdown text={issue.recommendation} /><label htmlFor={`part-${questionKey}-${issue.id}`}>Отдельное решение</label><textarea id={`part-${questionKey}-${issue.id}`} rows={2} maxLength={4000} value={draft.parts?.[issue.id] ?? discussion?.partAnswers?.[issue.id] ?? ""} onChange={event => setDraft(d => ({ ...d, parts: { ...d.parts, [issue.id]: event.target.value } }))} /><button className="secretaryButton" type="button" disabled={busy || !(draft.parts?.[issue.id] ?? discussion?.partAnswers?.[issue.id])?.trim()} onClick={() => void act(`/parts/${issue.id}`, { answer: draft.parts?.[issue.id] ?? discussion?.partAnswers?.[issue.id] })}>{discussion?.partAnswers?.[issue.id] ? "Сохранить изменение пункта" : "Сохранить решение пункта"}</button></article>)}
        <label htmlFor={`decision-${questionKey}`}>Окончательный ответ{brief?.issues?.length ? " по всем пунктам" : ""}</label>
        <textarea id={`decision-${questionKey}`} rows={3} maxLength={questionKey.startsWith("goal:") ? 4000 : 10_000} value={draft.answer} disabled={busy} onChange={event => setDraft(d => ({ ...d, answer: event.target.value }))} />
        <div className="dialogueActions"><button type="submit" className="secretaryButton primary" disabled={busy || !draft.answer.trim() || Boolean(brief?.issues?.some(i => !discussion?.partAnswers?.[i.id]))}>{busy ? <LoaderCircle className="spin" /> : <Send />} Принять решение</button>{decisionExtras}</div>
      </form> : <p className="secretaryContext">В этом обсуждении нет сохранённого решения.</p>}
    </div>}
  </div>;
}
