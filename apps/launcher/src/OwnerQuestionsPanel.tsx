import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, LoaderCircle, Plus, Square } from "lucide-react";
import { ownerHeaders } from "./AgentOpsPanel";
import { ownerQuestionBudgetText, type OwnerQuestionBudget } from "./owner-question-budget";
import { DecisionDialogue } from "./DecisionDialogue";

type Question = OwnerQuestionBudget & { id: string; agentId: string; title: string; goal: string; reason: string; discussionKey?: string; ownerReason: string; nextStep: string; updatedAt: string; rootTaskId: string };

const AGENT: Record<string, string> = { "app:buzha": "Бужа", "app:secretary": "Секретарь", "app:tove": "Шорёк", "app:factory": "Фабрика", owner: "ты" };
const agentName = (id: string) => AGENT[id] ?? (id.startsWith("task:") ? `подзадача ${id.slice(5)}` : id);

async function call<T>(apiBase: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${apiBase}/api/agent-ops/owner-questions${path}`, {
    method: body ? "POST" : "GET", headers: { ...await ownerHeaders(), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000)
  });
  const data = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(data.error || (response.status === 401 ? "Нужен вход владельца в Мастерской." : "SnarkRoute не ответил."));
  return data;
}

/** Questions the agent queue put to the owner: each one answered here, in one place (the Secretary tab). */
export function OwnerQuestionsPanel({ apiBase, onPendingChange }: { apiBase: string; onPendingChange?: (count: number) => void }) {
  const [questions, setQuestions] = useState<Question[]>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const requestVersion = useRef(0);
  const actionPending = useRef(false);
  const load = useCallback(async () => {
    if (actionPending.current) return;
    const version = ++requestVersion.current;
    try { const data = await call<{ questions: Question[] }>(apiBase, ""); if (version !== requestVersion.current || actionPending.current) return; setQuestions(data.questions); onPendingChange?.(data.questions.length); setError(""); }
    catch (reason) { if (version === requestVersion.current && !actionPending.current) setError(reason instanceof Error ? reason.message : String(reason)); }
  }, [apiBase, onPendingChange]);
  useEffect(() => { void load(); const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 30_000); return () => window.clearInterval(timer); }, [load]);
  async function act(question: Question, action: "extend" | "answer" | "stop") {
    actionPending.current = true; requestVersion.current++;
    setBusy(`${question.id}:${action}`); setError(""); setNotice("");
    try {
      await call(apiBase, `/${question.id}`, { action, note: "" });
      setQuestions(current => current?.filter(item => item.id !== question.id));
      setNotice(action === "stop" ? `Задача ${question.id} остановлена.` : action === "extend" ? `Запас задачи ${question.id} продлён — продолжение поставлено в очередь.` : `Ответ задаче ${question.id} передан — продолжение поставлено в очередь.`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { actionPending.current = false; setBusy(""); await load(); }
  }
  if (!questions?.length && !error) return null;
  return <section className="secretaryWorkspace ownerQuestions">
    <header className="secretaryHeader"><div><h2>Вопросы агентов</h2><p>Только решения и действия, которые действительно требуют твоего участия. Недоступные исполнители остаются в технической очереди.</p></div></header>
    {error ? <div className="errorBanner" role="alert">{error}</div> : null}
    {notice ? <div className="successBanner" role="status">{notice}</div> : null}
    {(questions ?? []).map(question => <article key={question.id} className="secretaryQuestion">
      <div className="secretaryMeta"><strong>{question.title}</strong><span>{agentName(question.agentId)} · {question.id} · {new Date(question.updatedAt).toLocaleString("ru-RU")}</span></div>
      <p className="secretaryContext"><b>{question.ownerReason === "external_barrier" ? "Нужно твоё действие:" : "Нужно решение:"}</b> {ownerQuestionBudgetText(question)}</p>
      <DecisionDialogue key={question.discussionKey ?? question.id} apiBase={apiBase} questionKey={question.discussionKey ?? `task:${question.id}`} question={question.reason} why={question.goal} options={question.nextStep} onDecision={() => void load()} decisionExtras={<>
        {question.budget ? <button type="button" className="secretaryButton primary" disabled={Boolean(busy)} onClick={() => void act(question, "extend")}>{busy === `${question.id}:extend` ? <LoaderCircle className="spin" /> : <Plus />} Продлить</button> : null}
        <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void act(question, "stop")}>{busy === `${question.id}:stop` ? <LoaderCircle className="spin" /> : <Square />} Остановить</button>
      </>} />
    </article>)}
    {questions && !questions.length ? <div className="secretaryEmpty"><CheckCircle2 /> Вопросов нет.</div> : null}
  </section>;
}
