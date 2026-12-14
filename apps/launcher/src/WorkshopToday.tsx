import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { AgentOpsStatus } from "./AgentOpsPanel";
import { workshopRequest, useOwnerSession } from "./ownerSession";
import { useWorkshopResource } from "./workshopActivity";
import { ProjectContext } from "./ProjectContext";
import { detachProject, projectPayload, type ProjectLink } from "./projectLinks";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import type { DataSnapshot } from "./workshopResource";
import { moveTodayBlock, readTodayLayout, visibleTodayBlocks, type TodayBlockId } from "./todayLayout";

const draftKey = "snarkroute.workshop.draft";
const todayLayoutKey = "snarkroute.workshop.today-layout";

const blockTitles: Record<TodayBlockId, string> = {
  compose: "Новое поручение",
  attention: "Требуется моё участие",
  active: "В работе",
  results: "Последние результаты",
};

function storedTodayLayout() {
  try { return readTodayLayout(localStorage.getItem(todayLayoutKey)); }
  catch { return readTodayLayout(null); }
}
type Priority = "low" | "normal" | "high" | "urgent";
type Kind = "text" | "analysis" | "code_edit" | "code_review";
type Draft = ProjectLink & {
  text: string; key: string;
  kind?: Kind; priority?: Priority; expectedResult?: string; criteria?: string;
};
type Preset = ProjectLink & { text?: string };
function readDraft(): Draft {
  try {
    const saved = JSON.parse(localStorage.getItem(draftKey) ?? "null") as Draft | null;
    if (saved && typeof saved.text === "string" && typeof saved.key === "string") return saved;
  } catch { /* unavailable or old browser state */ }
  return { text: "", key: crypto.randomUUID() };
}

const seenResultsKey = "snarkroute.workshop.results-seen";

function readSeenResults(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(seenResultsKey) ?? "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
}

function ResultCard({ apiBase, task, taskLink, onSeen }: {
  apiBase: string;
  task: AgentOpsStatus["tasks"][number];
  taskLink: (id: string) => string;
  onSeen: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const { revision, hasToken } = useOwnerSession();
  const base = "/api/agent-ops/tasks/" + encodeURIComponent(task.id);
  const path = base + "/result";
  const result = useWorkshopResource(apiBase + path + "@" + revision,
    signal => workshopRequest<{ result: { summary?: string; artifactPath?: string; changedFiles?: string[] } | null }>(apiBase, path, { signal }, true),
    { enabled: open && hasToken, interval: Infinity });
  const details = result.value?.result;
  const textPath = base + "/text-result";
  const body = useWorkshopResource(apiBase + textPath + "@" + revision,
    signal => workshopRequest<{ text: string | null; truncated: boolean }>(apiBase, textPath, { signal }, true),
    { enabled: open && hasToken && !!details?.artifactPath, interval: Infinity });
  useEffect(() => {
    if (open && result.state === "ready" && details && (!details.artifactPath || body.state === "ready")) onSeen(task.id);
  }, [open, result.state, details, body.state, task.id, onSeen]);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{task.title}</summary>
    <WorkshopDataNotice data={result} />
    {details?.summary ? <p>{details.summary}</p> : null}
    {details?.changedFiles?.length ? <p>Изменено файлов {details.changedFiles.length}</p> : null}
    {details?.artifactPath ? <WorkshopDataNotice data={body} /> : null}
    {body.value?.text ? <><pre className="opsLog">{body.value.text}</pre>{body.value.truncated ? <p>Показано начало результата.</p> : null}</> : null}
    <a href={taskLink(task.id)}>Открыть поручение</a>
  </details>;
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
  const currentKey = useRef(draft.key);
  const [showContext, setShowContext] = useState(false);
  const [layout, setLayout] = useState(storedTodayLayout);
  useEffect(() => {
    try { localStorage.setItem(todayLayoutKey, JSON.stringify(layout)); } catch { /* optional persistence */ }
  }, [layout]);
  function toggleBlock(id: TodayBlockId, property: "pinned" | "hidden") {
    setLayout(previous => previous.map(block => block.id === id ? { ...block, [property]: !block[property] } : block));
  }
  function moveBlock(id: TodayBlockId, direction: -1 | 1) {
    setLayout(previous => moveTodayBlock(previous, id, direction));
  }
  const [seen, setSeen] = useState(readSeenResults);
  const markSeen = useCallback((id: string) => {
    setSeen(previous => {
      if (previous.includes(id)) return previous;
      const next = [...previous, id].slice(-200);
      try { localStorage.setItem(seenResultsKey, JSON.stringify(next)); } catch { /* optional persistence */ }
      return next;
    });
  }, []);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<string>();
  function saveDraft(next: Draft) {
    currentKey.current = next.key;
    setDraft(next);
    try { localStorage.setItem(draftKey, JSON.stringify(next)); } catch { /* screen remains usable */ }
  }
  const lastPreset = useRef<Preset>();
  useEffect(() => {
    if (!preset || preset === lastPreset.current) return;
    lastPreset.current = preset;
    setShowContext(false);
    setSaved("");
    setError("");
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
          source: "Мастерская · Сегодня", idempotencyKey: draft.key, ...projectPayload(draft),
          kind: draft.kind, priority: draft.priority, expectedResult: draft.expectedResult,
          doneCriteria: draft.criteria?.split("\n").map(line => line.trim()).filter(Boolean),
        }),
      }, true);
      if (!response.taskId) throw new Error("Сервер не вернул номер поручения.");
      setSaved(response.taskId);
      if (currentKey.current === draft.key) {
        setShowContext(false);
        saveDraft({ text: "", key: crypto.randomUUID() });
      }
      window.dispatchEvent(new Event("snarkroute:agent-ops-changed"));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setSending(false); }
  }
  const tasks = owner ? data.value?.tasks : undefined;
  const active = tasks?.filter(task => ["running", "waiting_window", "waiting_resources", "waiting_executor", "awaiting_verification"].includes(task.state));
  const complete = tasks?.filter(task => task.state === "verified");
  const blocks: Record<TodayBlockId, ReactNode> = {
    compose: <form className="workshopDeskCard workshopCompose" style={{ gridColumn: "1 / -1" }} onSubmit={event => void submit(event)}>
      <label htmlFor="workshop-task-draft">{blockTitles.compose}</label>
      <textarea id="workshop-task-draft" rows={4} maxLength={12000} placeholder="Что нужно сделать?" value={draft.text}
        disabled={sending} onChange={event => changeDraft({ text: event.target.value })} />
      {draft.workspace && <div className="projectDraft">
        <span>Проект · {draft.project || draft.workspace} </span>
        <button className="secretaryButton" type="button" disabled={sending} onClick={() => {
          setShowContext(false); saveDraft({ ...detachProject(draft), key: crypto.randomUUID() });
        }}>Отвязать</button>
        {draft.projectId && owner ? <details open={showContext} onToggle={event => setShowContext(event.currentTarget.open)}>
          <summary>Что войдёт в поручение</summary>
          {showContext && <ProjectContext key={draft.projectId} apiBase={apiBase} link={draft} prompt={draft.text.trim()} />}
        </details> : !draft.projectId ? <p>В старом черновике указана только папка. Для подбора материалов выберите проект заново.</p> : null}
      </div>}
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
    </form>,
    attention: <section className="workshopDeskCard">
      <h2>{blockTitles.attention}</h2>
      <a href="#secretary">{attention == null ? "Открыть Секретаря" : `Открыть Секретаря (${attention})`}</a>
    </section>,
    active: <section className="workshopDeskCard">
      <h2>{blockTitles.active}</h2>
      {!owner ? <p>Поручения доступны после входа.</p> : <WorkshopDataNotice data={data} />}
      {data.state === "ready" && active?.length === 0 ? <p>Активных поручений нет.</p> : null}
      {active?.slice(0, 6).map(task => <article key={task.id}><a href={taskLink(task.id)}>{task.title}</a><p>{task.reason}{task.executor ? ` · ${task.executor}` : ""}</p></article>)}
    </section>,
    results: <section className="workshopDeskCard">
      <h2>{blockTitles.results}</h2>
      {data.state === "ready" && complete?.length === 0 ? <p>Принятых результатов в списке нет.</p> : null}
      {complete ? complete.slice(0, 6).sort((a, b) => Number(seen.includes(a.id)) - Number(seen.includes(b.id)))
        .map(task => <ResultCard key={task.id} apiBase={apiBase} task={task} taskLink={taskLink} onSeen={markSeen} />) : null}
      {owner ? null : <a href="#goals">Открыть задачи</a>}
    </section>,
  };
  const visibleBlocks = visibleTodayBlocks(layout);

  return <div className="workshopDesk">
    <h1>Сегодня</h1>
    <div className="workshopDeskGrid">
      {visibleBlocks.map(({ id }) => <Fragment key={id}>{blocks[id]}</Fragment>)}
    </div>
    <details className="workshopTaskConditions">
      <summary>Настроить блоки</summary>
      <div>
        {[...visibleBlocks, ...layout.filter(block => block.hidden)].map(block => {
          const title = blockTitles[block.id];
          const peers = visibleBlocks.filter(peer => peer.pinned === block.pinned);
          const index = peers.indexOf(block);
          return <div key={block.id} role="group" aria-label={title}>
            <strong>{title}</strong>
            <div>
              <button className="secretaryButton" type="button" onClick={() => toggleBlock(block.id, "hidden")}>
                {block.hidden ? "Показать" : "Скрыть"}
              </button>{" "}
              <button className="secretaryButton" type="button" disabled={block.hidden} onClick={() => toggleBlock(block.id, "pinned")}>
                {block.pinned ? "Открепить" : "Закрепить"}
              </button>{" "}
              <button className="secretaryButton" type="button" disabled={index <= 0} onClick={() => moveBlock(block.id, -1)}>
                Выше
              </button>{" "}
              <button className="secretaryButton" type="button" disabled={index < 0 || index >= peers.length - 1} onClick={() => moveBlock(block.id, 1)}>
                Ниже
              </button>
            </div>
          </div>;
        })}
        <button className="secretaryButton" type="button" onClick={() => setLayout(readTodayLayout(null))}>Сбросить настройку</button>
      </div>
    </details>
  </div>;
}
