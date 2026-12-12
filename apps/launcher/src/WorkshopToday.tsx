import { useEffect, useRef, useState, type FormEvent } from "react";
import type { AgentOpsStatus } from "./AgentOpsPanel";
import { workshopRequest } from "./ownerSession";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import type { DataSnapshot } from "./workshopResource";

const draftKey = "snarkroute.workshop.draft";
type Priority = "low" | "normal" | "high" | "urgent";
type Kind = "text" | "analysis" | "code_edit" | "code_review";
type Draft = {
  text: string; key: string; workspace?: string; project?: string;
  kind?: Kind; priority?: Priority; expectedResult?: string; criteria?: string;
};
type Preset = { text?: string; workspace?: string; project?: string };
function readDraft(): Draft {
  try {
    const saved = JSON.parse(localStorage.getItem(draftKey) ?? "null") as Draft | null;
    if (saved && typeof saved.text === "string" && typeof saved.key === "string") return saved;
  } catch { /* unavailable or old browser state */ }
  return { text: "", key: crypto.randomUUID() };
}

export function WorkshopToday({ apiBase, owner, data, taskLink, attention, preset }: {
  apiBase: string;
  owner: boolean;
  data: DataSnapshot<AgentOpsStatus>;
  taskLink: (id: string) => string;
  attention: number | undefined;
  preset?: Preset;
}) {
  const [draft, setDraft] = useState(readDraft);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<string>();
  function saveDraft(next: Draft) {
    setDraft(next);
    try { localStorage.setItem(draftKey, JSON.stringify(next)); } catch { /* screen remains usable */ }
  }
  const lastPreset = useRef<Preset>();
  useEffect(() => {
    if (!preset || preset === lastPreset.current) return;
    lastPreset.current = preset;
    saveDraft({ ...draft, ...preset, text: preset.text ?? draft.text, key: crypto.randomUUID() });
  }, [draft, preset]);
  function changeDraft(next: Partial<Draft>) { saveDraft({ ...draft, ...next, key: crypto.randomUUID() }); }
  async function submit(event: FormEvent) {
    event.preventDefault();
    const prompt = draft.text.trim();
    if (!prompt || sending || !owner) return;
    setSending(true);
    setError("");
    try {
      const response = await workshopRequest<{ taskId: string }>(apiBase, "/api/agent-ops/handoff/prepare", {
        method: "POST",
        body: JSON.stringify({
          title: prompt.split("\n")[0].slice(0, 100), summary: prompt, prompt,
          source: "Мастерская · Сегодня", idempotencyKey: draft.key, workspace: draft.workspace,
          kind: draft.kind, priority: draft.priority, expectedResult: draft.expectedResult,
          doneCriteria: draft.criteria?.split("\n").map(line => line.trim()).filter(Boolean),
        }),
      }, true);
      if (!response.taskId) throw new Error("Сервер не вернул номер поручения.");
      setSaved(response.taskId);
      saveDraft({ text: "", key: crypto.randomUUID() });
      window.dispatchEvent(new Event("snarkroute:agent-ops-changed"));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setSending(false); }
  }
  const tasks = owner ? data.value?.tasks : undefined;
  const active = tasks?.filter(task => ["running", "waiting_window", "waiting_resources", "waiting_executor", "awaiting_verification"].includes(task.state));
  const complete = tasks?.filter(task => task.state === "verified");
  return <div className="workshopDesk">
    <h1>Сегодня</h1>
    <form className="workshopDeskCard workshopCompose" onSubmit={event => void submit(event)}>
      <label htmlFor="workshop-task-draft">Новое поручение</label>
      <textarea id="workshop-task-draft" rows={4} maxLength={12000} placeholder="Что нужно сделать?" value={draft.text}
        disabled={sending} onChange={event => changeDraft({ text: event.target.value })} />
      {draft.workspace ? <div>Проект · {draft.project ?? draft.workspace} <button className="secretaryButton" type="button" onClick={() => changeDraft({ workspace: undefined, project: undefined })}>Отвязать</button></div> : null}
      <details className="workshopTaskConditions">
        <summary>Условия поручения</summary>
        <div>
          <label>Тип работы <select value={draft.kind ?? "code_edit"} disabled={sending}
            onChange={event => changeDraft({ kind: event.target.value as Kind })}>
            <option value="code_edit">Изменение проекта</option><option value="code_review">Проверка кода</option><option value="text">Текст</option><option value="analysis">Анализ</option>
          </select></label>
          <label>Приоритет <select value={draft.priority ?? "normal"} disabled={sending}
            onChange={event => changeDraft({ priority: event.target.value as Priority })}>
            <option value="low">Низкий</option><option value="normal">Обычный</option><option value="high">Высокий</option><option value="urgent">Срочный</option>
          </select></label>
          <label>Ожидаемый результат <input value={draft.expectedResult ?? ""} disabled={sending} maxLength={4000}
            onChange={event => changeDraft({ expectedResult: event.target.value })} /></label>
          <label>Критерии приёмки, по одному на строку <textarea value={draft.criteria ?? ""} disabled={sending} rows={3} maxLength={6000}
            onChange={event => changeDraft({ criteria: event.target.value })} /></label>
        </div>
      </details>
      <button className="secretaryButton primary" type="submit" disabled={!owner || sending || !draft.text.trim()}>{sending ? "Сохраняю…" : "Подготовить к передаче"}</button>
      {saved ? <p role="status"><a href={taskLink(saved)}>Поручение готово к передаче</a></p> : null}
      {error ? <p className="errorBanner" role="alert">{error}</p> : null}
    </form>
    <div className="workshopDeskGrid">
      <section className="workshopDeskCard">
        <h2>Требуется моё участие</h2>
        <a href="#secretary">{attention == null ? "Открыть Секретаря" : `Открыть Секретаря (${attention})`}</a>
      </section>
      <section className="workshopDeskCard">
        <h2>В работе</h2>
        {!owner ? <p>Поручения доступны после входа.</p> : <WorkshopDataNotice data={data} />}
        {data.state === "ready" && active?.length === 0 ? <p>Активных поручений нет.</p> : null}
        {active?.slice(0, 6).map(task => <article key={task.id}><a href={taskLink(task.id)}>{task.title}</a><p>{task.reason}{task.executor ? ` · ${task.executor}` : ""}</p></article>)}
      </section>
      <section className="workshopDeskCard">
        <h2>Последние результаты</h2>
        {data.state === "ready" && complete?.length === 0 ? <p>Принятых результатов в списке нет.</p> : null}
        {complete?.slice(0, 6).map(task => <article key={task.id}><a href={taskLink(task.id)}>{task.title}</a></article>)}
        {owner ? null : <a href="#goals">Открыть задачи</a>}
      </section>
    </div>
  </div>;
}
