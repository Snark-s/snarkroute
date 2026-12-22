import { humanError } from "./workshopResource";
import { useWorkshopResource } from "./workshopActivity";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import { useState } from "react";
import { CheckCircle2, KeyRound, LoaderCircle, Plus, Square, X } from "lucide-react";
import { ownerQuestionBudgetText, type OwnerQuestionBudget } from "./owner-question-budget";
import { DecisionDialogue } from "./DecisionDialogue";

type Question = OwnerQuestionBudget & { projectId?: string; id: string; agentId: string; title: string; goal: string; reason: string; discussionKey?: string; ownerReason: string; nextStep: string; updatedAt: string; rootTaskId: string };

type GoalQuestion = { goalId: string; discussionKey?: string; title: string; reason: string; text: string; at: string; by: string };
// D-24: a power of attorney an agent asked for from a chat with the owner.
type GrantRequest = { id: string; agentLabel: string; scopes: string[]; reason: string; code: string; ttlMinutes: number; createdAt: string; requestExpiresAt: string };
type ActiveGrant = { id: string; agentLabel: string; scopes: string[]; expiresAt?: string; uses: number };
const SCOPE: Record<string, string> = { "tasks.control_any": "пауза и отмена задач других агентов", "tasks.resolve_any": "решения по задачам других агентов (без «принять без проверок»)", "goals.manage_any": "пауза и закрытие целей других агентов" };
const GOAL_REASON: Record<string, string> = { needs_money: "Нужны деньги:", owner_decision: "Нужно решение:", external_barrier: "Нужно твоё действие:", unobtainable_info: "Нужны сведения:" };

const AGENT: Record<string, string> = { "app:buzha": "Бужа", "app:secretary": "Секретарь", "app:tove": "Шорёк", "app:factory": "Фабрика", owner: "ты" };
export const agentName = (id: string) => AGENT[id] ?? (id.startsWith("task:") ? `подзадача ${id.slice(5)}` : id);

type OwnerInbox = { incomplete?: boolean; questions: Question[]; goalQuestions?: GoalQuestion[]; grantRequests?: GrantRequest[]; activeGrants?: ActiveGrant[] };
const inboxPath = "/api/agent-ops/owner-questions";
export function useOwnerQuestionsInbox(apiBase: string, enabled: boolean) {
  const { revision } = useOwnerSession();
  return useWorkshopResource(apiBase + inboxPath + "@" + revision,
    signal => workshopRequest<OwnerInbox>(apiBase, inboxPath, { signal }, true),
    { enabled, interval: 60_000, changeEvent: "snarkroute:agent-ops-changed", empty: data => !data.questions.length && !data.goalQuestions?.length && !data.grantRequests?.length && !data.activeGrants?.length });
}

export function OwnerQuestionsPanel({ apiBase, target }: { apiBase: string; target?: string }) {
  const { hasToken } = useOwnerSession();
  const source = useOwnerQuestionsInbox(apiBase, hasToken);
  const inbox = source.state === "ready" ? source.value : undefined;
  const questions = inbox?.questions.filter(q => target === "task:" + q.id) ?? [];
  const goalQuestions = inbox?.goalQuestions?.filter(q => target === "goal:" + q.goalId) ?? [];
  const grantRequests = inbox?.grantRequests?.filter(g => target === "grant:" + g.id) ?? [];
  const activeGrants = !target ? inbox?.activeGrants ?? [] : [];
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  async function act(question: Question, action: "extend" | "stop") {
    if (busy || source.state !== "ready") return;
    setBusy(`${question.id}:${action}`); setError(""); setNotice("");
    try {
      await workshopRequest(apiBase, inboxPath + "/" + encodeURIComponent(question.id), { method: "POST", body: JSON.stringify({ action, note: "", discussionKey: question.discussionKey }) }, true);
      setNotice(action === "stop" ? `Задача ${question.id} остановлена.` : `Запас задачи ${question.id} продлён. Продолжение поставлено в очередь.`);
    } catch (reason) { setError(humanError(reason)); }
    finally { setBusy(""); source.refresh(); }
  }
  async function grantAction(id: string, action: "approve" | "deny" | "revoke") {
    if (busy || source.state !== "ready") return;
    setBusy(`${id}:${action}`); setError(""); setNotice("");
    try {
      await workshopRequest(apiBase, "/api/agent-ops/owner-grants/" + encodeURIComponent(id),
        { method: "POST", body: JSON.stringify({ action }) }, true, 30_000);
      setNotice(action === "approve" ? `Доверенность ${id} выдана.` : action === "deny" ? `Отказано: ${id}.` : `Доверенность ${id} отозвана.`);
    } catch (reason) { setError(humanError(reason)); }
    finally { setBusy(""); source.refresh(); }
  }
  if (!questions.length && !goalQuestions.length && !grantRequests.length && !activeGrants.length && !error && !notice) return null;
  return <section className="secretaryWorkspace ownerQuestions">
    {(questions.length || goalQuestions.length || grantRequests.length) ? <h3>Вопросы агентов</h3>
      : activeGrants.length > 0 && <h3>Действующие доверенности</h3>}
    <WorkshopDataNotice data={source} />
    {error ? <div className="errorBanner" role="alert">{error}</div> : null}
    {notice ? <div className="successBanner" role="status">{notice}</div> : null}
    {grantRequests.map(grant => <article key={grant.id} className="secretaryQuestion">
      <div className="secretaryMeta"><strong><KeyRound /> Доверенность: {grant.agentLabel}</strong><span>код {grant.code} · {grant.ttlMinutes} мин · просьба до {new Date(grant.requestExpiresAt).toLocaleTimeString("ru-RU")}</span></div>
      <p className="secretaryContext"><b>Просит:</b> {grant.scopes.map(scope => SCOPE[scope] ?? scope).join("; ")}.<br /><b>Зачем:</b> {grant.reason}<br />Сверь код с тем, что агент показал в чате.</p>
      <div className="secretaryForm">
        <button type="button" className="secretaryButton primary" disabled={Boolean(busy)} onClick={() => void grantAction(grant.id, "approve")}>{busy === `${grant.id}:approve` ? <LoaderCircle className="spin" /> : <CheckCircle2 />} Разрешить</button>
        <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void grantAction(grant.id, "deny")}>{busy === `${grant.id}:deny` ? <LoaderCircle className="spin" /> : <X />} Отказать</button>
      </div>
      <DecisionDialogue key={"grant:" + grant.id} discussOnly apiBase={apiBase} questionKey={"grant:" + grant.id} question={grant.reason} why={grant.scopes.map(scope => SCOPE[scope] ?? scope).join("; ")} />
    </article>)}
    {activeGrants.map(grant => <article key={grant.id} className="secretaryQuestion">
      <div className="secretaryMeta"><strong><KeyRound /> Действует доверенность: {grant.agentLabel}</strong><span>{grant.id} · до {grant.expiresAt ? new Date(grant.expiresAt).toLocaleString("ru-RU") : "—"} · действий: {grant.uses}</span></div>
      <p className="secretaryContext">{grant.scopes.map(scope => SCOPE[scope] ?? scope).join("; ")}.</p>
      <div className="secretaryForm"><button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void grantAction(grant.id, "revoke")}>{busy === `${grant.id}:revoke` ? <LoaderCircle className="spin" /> : <Square />} Отозвать</button></div>
    </article>)}
    {(questions ?? []).map(question => <article key={question.id} className="secretaryQuestion">
      <div className="secretaryMeta"><strong>{question.title}</strong><span>{agentName(question.agentId)} · {question.id} · {new Date(question.updatedAt).toLocaleString("ru-RU")}</span></div>
      <p className="secretaryContext"><b>{question.ownerReason === "external_barrier" ? "Нужно твоё действие:" : "Нужно решение:"}</b> {ownerQuestionBudgetText(question)}</p>
      <DecisionDialogue key={question.discussionKey ?? question.id} apiBase={apiBase} questionKey={question.discussionKey ?? `task:${question.id}`} question={question.reason} why={question.goal} options={question.nextStep} onDecision={() => source.refresh()} decisionExtras={<>
        {question.budget ? <button type="button" className="secretaryButton primary" disabled={Boolean(busy)} onClick={() => void act(question, "extend")}>{busy === `${question.id}:extend` ? <LoaderCircle className="spin" /> : <Plus />} Продлить</button> : null}
        <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void act(question, "stop")}>{busy === `${question.id}:stop` ? <LoaderCircle className="spin" /> : <Square />} Остановить</button>
      </>} />
    </article>)}
    {goalQuestions.map(question => <article key={question.goalId} className="secretaryQuestion">
      <div className="secretaryMeta"><strong>Цель: {question.title}</strong><span>{agentName(question.by)} · {question.goalId} · {new Date(question.at).toLocaleString("ru-RU")}</span></div>
      <p className="secretaryContext" style={{ whiteSpace: "pre-wrap" }}><b>{GOAL_REASON[question.reason] ?? "Нужен ты:"}</b> {question.text}</p>
      {question.discussionKey
        ? <DecisionDialogue key={question.discussionKey} apiBase={apiBase} questionKey={question.discussionKey} question={question.text}
            why={question.title} onDecision={source.refresh} />
        : <p role="status">Для обсуждения цели обнови сервер Мастерской.</p>}
    </article>)}
  </section>;
}
