import { useWorkshopActive } from "./workshopActivity";
import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, KeyRound, LoaderCircle, Plus, Square, X } from "lucide-react";
import { ownerHeaders } from "./AgentOpsPanel";
import { ownerQuestionBudgetText, type OwnerQuestionBudget } from "./owner-question-budget";
import { DecisionDialogue } from "./DecisionDialogue";

type Question = OwnerQuestionBudget & { id: string; agentId: string; title: string; goal: string; reason: string; discussionKey?: string; ownerReason: string; nextStep: string; updatedAt: string; rootTaskId: string };

type GoalQuestion = { goalId: string; title: string; reason: string; text: string; at: string; by: string };
// D-24: a power of attorney an agent asked for from a chat with the owner.
type GrantRequest = { id: string; agentLabel: string; scopes: string[]; reason: string; code: string; ttlMinutes: number; createdAt: string; requestExpiresAt: string };
type ActiveGrant = { id: string; agentLabel: string; scopes: string[]; expiresAt?: string; uses: number };
const SCOPE: Record<string, string> = { "tasks.control_any": "пауза и отмена задач других агентов", "tasks.resolve_any": "решения по задачам других агентов (без «принять без проверок»)", "goals.manage_any": "пауза и закрытие целей других агентов" };
const GOAL_REASON: Record<string, string> = { needs_money: "Нужны деньги:", owner_decision: "Нужно решение:", external_barrier: "Нужно твоё действие:", unobtainable_info: "Нужны сведения:" };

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
export function OwnerQuestionsPanel({ apiBase, onPendingChange, actionableOnly = false }: { apiBase: string; onPendingChange?: (count: number) => void; actionableOnly?: boolean }) {
  const [questions, setQuestions] = useState<Question[]>();
  const [goalQuestions, setGoalQuestions] = useState<GoalQuestion[]>([]);
  const [grantRequests, setGrantRequests] = useState<GrantRequest[]>([]);
  const [activeGrants, setActiveGrants] = useState<ActiveGrant[]>([]);
  const [replies, setReplies] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const requestVersion = useRef(0);
  const actionPending = useRef(false);
  const load = useCallback(async () => {
    if (actionPending.current) return;
    const version = ++requestVersion.current;
    try { const data = await call<{ questions: Question[]; goalQuestions?: GoalQuestion[]; grantRequests?: GrantRequest[]; activeGrants?: ActiveGrant[] }>(apiBase, ""); if (version !== requestVersion.current || actionPending.current) return; setQuestions(data.questions); setGoalQuestions(data.goalQuestions ?? []); setGrantRequests(data.grantRequests ?? []); setActiveGrants(data.activeGrants ?? []); onPendingChange?.(data.questions.length + (data.goalQuestions?.length ?? 0) + (data.grantRequests?.length ?? 0)); setError(""); }
    catch (reason) { if (version === requestVersion.current && !actionPending.current) setError(reason instanceof Error ? reason.message : String(reason)); }
  }, [apiBase, onPendingChange]);
  const viewActive = useWorkshopActive();
  useEffect(() => { if (!viewActive) return; void load(); const timer = window.setInterval(() => void load(), 60_000); return () => window.clearInterval(timer); }, [load, viewActive]);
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
  async function answerGoal(question: GoalQuestion) {
    const answer = (replies[question.goalId] ?? "").trim();
    if (!answer) return;
    actionPending.current = true; requestVersion.current++;
    setBusy(`${question.goalId}:answer`); setError(""); setNotice("");
    try {
      const response = await fetch(`${apiBase}/api/agent-ops/goals/${question.goalId}/answer`, { method: "POST", headers: { ...await ownerHeaders(), "Content-Type": "application/json" }, body: JSON.stringify({ answer }), signal: AbortSignal.timeout(30_000) });
      const data = await response.json() as { error?: string };
      if (!response.ok) throw new Error(data.error || "SnarkRoute не ответил.");
      setGoalQuestions(current => current.filter(item => item.goalId !== question.goalId));
      setReplies(current => { const next = { ...current }; delete next[question.goalId]; return next; });
      setNotice(`Ответ по цели «${question.title}» записан и передан исполнителю.`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { actionPending.current = false; setBusy(""); await load(); }
  }
  async function grantAction(id: string, action: "approve" | "deny" | "revoke") {
    actionPending.current = true; requestVersion.current++;
    setBusy(`${id}:${action}`); setError(""); setNotice("");
    try {
      const response = await fetch(`${apiBase}/api/agent-ops/owner-grants/${id}`, { method: "POST", headers: { ...await ownerHeaders(), "Content-Type": "application/json" }, body: JSON.stringify({ action }), signal: AbortSignal.timeout(30_000) });
      const data = await response.json() as { error?: string };
      if (!response.ok) throw new Error(data.error || "SnarkRoute не ответил.");
      setNotice(action === "approve" ? `Доверенность ${id} выдана.` : action === "deny" ? `Отказано: ${id}.` : `Доверенность ${id} отозвана.`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { actionPending.current = false; setBusy(""); await load(); }
  }
  if (!questions?.length && !goalQuestions.length && !grantRequests.length && (actionableOnly || !activeGrants.length) && !error) return null;
  return <section className="secretaryWorkspace ownerQuestions">
    {actionableOnly ? <h4>Вопросы агентов</h4> : <header className="secretaryHeader"><div><h2>Вопросы агентов</h2><p>Только решения и действия, которые действительно требуют твоего участия. Недоступные исполнители остаются в технической очереди.</p></div></header>}
    {error ? <div className="errorBanner" role="alert">{error}</div> : null}
    {notice ? <div className="successBanner" role="status">{notice}</div> : null}
    {grantRequests.map(grant => <article key={grant.id} className="secretaryQuestion">
      <div className="secretaryMeta"><strong><KeyRound /> Доверенность: {grant.agentLabel}</strong><span>код {grant.code} · {grant.ttlMinutes} мин · просьба до {new Date(grant.requestExpiresAt).toLocaleTimeString("ru-RU")}</span></div>
      <p className="secretaryContext"><b>Просит:</b> {grant.scopes.map(scope => SCOPE[scope] ?? scope).join("; ")}.<br /><b>Зачем:</b> {grant.reason}<br />Сверь код с тем, что агент показал в чате.</p>
      <div className="secretaryForm">
        <button type="button" className="secretaryButton primary" disabled={Boolean(busy)} onClick={() => void grantAction(grant.id, "approve")}>{busy === `${grant.id}:approve` ? <LoaderCircle className="spin" /> : <CheckCircle2 />} Разрешить</button>
        <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void grantAction(grant.id, "deny")}>{busy === `${grant.id}:deny` ? <LoaderCircle className="spin" /> : <X />} Отказать</button>
      </div>
    </article>)}
    {!actionableOnly && activeGrants.map(grant => <article key={grant.id} className="secretaryQuestion">
      <div className="secretaryMeta"><strong><KeyRound /> Действует доверенность: {grant.agentLabel}</strong><span>{grant.id} · до {grant.expiresAt ? new Date(grant.expiresAt).toLocaleString("ru-RU") : "—"} · действий: {grant.uses}</span></div>
      <p className="secretaryContext">{grant.scopes.map(scope => SCOPE[scope] ?? scope).join("; ")}.</p>
      <div className="secretaryForm"><button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void grantAction(grant.id, "revoke")}>{busy === `${grant.id}:revoke` ? <LoaderCircle className="spin" /> : <Square />} Отозвать</button></div>
    </article>)}
    {(questions ?? []).map(question => <article key={question.id} className="secretaryQuestion">
      <div className="secretaryMeta"><strong>{question.title}</strong><span>{agentName(question.agentId)} · {question.id} · {new Date(question.updatedAt).toLocaleString("ru-RU")}</span></div>
      <p className="secretaryContext"><b>{question.ownerReason === "external_barrier" ? "Нужно твоё действие:" : "Нужно решение:"}</b> {ownerQuestionBudgetText(question)}</p>
      <DecisionDialogue key={question.discussionKey ?? question.id} apiBase={apiBase} questionKey={question.discussionKey ?? `task:${question.id}`} question={question.reason} why={question.goal} options={question.nextStep} onDecision={() => void load()} decisionExtras={<>
        {question.budget ? <button type="button" className="secretaryButton primary" disabled={Boolean(busy)} onClick={() => void act(question, "extend")}>{busy === `${question.id}:extend` ? <LoaderCircle className="spin" /> : <Plus />} Продлить</button> : null}
        <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void act(question, "stop")}>{busy === `${question.id}:stop` ? <LoaderCircle className="spin" /> : <Square />} Остановить</button>
      </>} />
    </article>)}
    {goalQuestions.map(question => <article key={question.goalId} className="secretaryQuestion">
      <div className="secretaryMeta"><strong>Цель: {question.title}</strong><span>{agentName(question.by)} · {question.goalId} · {new Date(question.at).toLocaleString("ru-RU")}</span></div>
      <p className="secretaryContext" style={{ whiteSpace: "pre-wrap" }}><b>{GOAL_REASON[question.reason] ?? "Нужен ты:"}</b> {question.text}</p>
      <form className="secretaryForm" onSubmit={event => { event.preventDefault(); void answerGoal(question); }}>
        <input placeholder="Твой ответ" value={replies[question.goalId] ?? ""} maxLength={4000} disabled={Boolean(busy)} onChange={event => setReplies(current => ({ ...current, [question.goalId]: event.target.value }))} />
        <button type="submit" className="secretaryButton primary" disabled={Boolean(busy) || !(replies[question.goalId] ?? "").trim()}>{busy === `${question.goalId}:answer` ? <LoaderCircle className="spin" /> : null} Ответить</button>
      </form>
    </article>)}
    {questions && !questions.length && !goalQuestions.length && !grantRequests.length && !activeGrants.length ? <div className="secretaryEmpty"><CheckCircle2 /> Вопросов нет.</div> : null}
  </section>;
}
