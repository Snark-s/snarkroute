import { humanError } from "./workshopResource";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { AgentOpsStatus } from "./AgentOpsPanel";
import { workshopRequest, useOwnerSession } from "./ownerSession";
import { useWorkshopResource } from "./workshopActivity";
import { ProjectContext } from "./ProjectContext";
import { mergePrompt } from "./commandIntent";
import { TaskAttachments } from "./TaskAttachments";
import { ResultFiles, ResultMedia } from "./TaskResults";
import { remember, forget, uploads, validLinks, type DraftFile } from "./draftFiles";
import { detachProject, projectPayload, type ProjectLink } from "./projectLinks";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import type { DataSnapshot } from "./workshopResource";
import { readSentOrders, rememberOrder } from "./sentOrders";
import type { Recommendation } from "./AdvancedDispatch";
import { automaticChoice, loadChoice, newRequestKey, type AdvancedExecutorView } from "./advancedDispatchModel";
const draftKey = "snarkroute.workshop.draft";
type Priority = "low" | "normal" | "high" | "urgent";
type Kind = "text" | "analysis" | "code_edit" | "code_review";
type Draft = ProjectLink & {
  text: string; key: string; files?: DraftFile[]; links?: string;
  deadline?: string; format?: string; review?: string; strong?: boolean;
  runWhen?: "computer_free"; kind?: Kind; priority?: Priority; expectedResult?: string; criteria?: string;
};
type Preset = ProjectLink & { text?: string; runWhen?: "computer_free" };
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

type Changes = { files: Array<{ path: string; text?: string; truncated?: boolean; hidden?: string }>; total: number; note?: string };
function ResultChanges({ apiBase, taskId }: { apiBase: string; taskId: string }) {
  const [open, setOpen] = useState(false);
  const { revision, hasToken } = useOwnerSession();
  const path = "/api/agent-ops/tasks/" + encodeURIComponent(taskId) + "/changes";
  const data = useWorkshopResource(apiBase + path + "@" + revision, signal => workshopRequest<Changes>(apiBase, path, { signal }, true, 30_000), { enabled: open && hasToken, interval: Infinity });
  return <details className="taskResultChanges" onToggle={event => { event.stopPropagation(); setOpen(event.currentTarget.open); }}>
    <summary>Что изменено</summary>
    {open ? <WorkshopDataNotice data={data} /> : null}
    {data.value?.note ? <p>{data.value.note}</p> : null}
    {data.value?.files.map(file => <details key={file.path} onToggle={event => event.stopPropagation()}><summary>{file.path}</summary>
      {file.hidden ? <p>{file.hidden}</p> : <pre className="opsLog taskDiff">{file.text!.split("\n").map((line, index) => <span key={index} data-line={/^\+(?!\+\+)/.test(line) ? "add" : /^-(?!--)/.test(line) ? "del" : undefined}>{line + "\n"}</span>)}</pre>}
      {file.truncated ? <p>Показано начало изменений.</p> : null}</details>)}
    {data.value && data.value.total > data.value.files.length ? <p>Показаны первые {data.value.files.length} файлов из {data.value.total}.</p> : null}
  </details>;
}

function ResultActions({ apiBase, task, reviewId }: { apiBase: string; task: AgentOpsStatus["tasks"][number]; reviewId?: string }) {
  const [note, setNote] = useState(""), [busy, setBusy] = useState(false), [message, setMessage] = useState("");
  const base = "/api/agent-ops/tasks/" + encodeURIComponent(task.id);
  const post = async (path: string, body: object, done: string) => {
    setBusy(true); setMessage("");
    try { await workshopRequest(apiBase, base + path, { method: "POST", body: JSON.stringify(body) }, true, 20_000); setMessage(done); window.dispatchEvent(new Event("snarkroute:agent-ops-changed")); return true; }
    catch (reason) { setMessage(humanError(reason)); return false; }
    finally { setBusy(false); }
  };
  return <div className="taskResultActions">
    {task.workdir ? <button type="button" className="secretaryButton" disabled={busy} onClick={() => void post("/open-folder", {}, "Папка открыта в Проводнике.")}>Открыть папку</button> : null}
    {reviewId ? <details onToggle={event => event.stopPropagation()}><summary>На доработку</summary>
      <textarea rows={3} maxLength={6000} value={note} placeholder="Что исправить" aria-label={"Замечания: " + task.title} onChange={event => setNote(event.target.value)} />
      <button type="button" className="secretaryButton" disabled={busy || !note.trim()} onClick={() => void post("/owner-review", { reviewId, decision: "rework", note: note.trim() }, "Замечания сохранены. Выбери исполнителя в разделе «Задачи».").then(ok => { if (ok) setNote(""); })}>Вернуть на доработку</button>
    </details> : null}
    {message ? <small role="status">{message}</small> : null}
  </div>;
}

/** Who could take the order right now and why not the others: the same words as in the bar above. */
export function executorsNow(executors: AgentOpsStatus["executors"]): string {
  return executors.filter(item => ["codex_cli", "claude_code"].includes(item.id)).map(item => {
    const left = Math.min(...(item.ledger.quota.windows ?? []).map(window => 100 - (window.usedPercent ?? 100)));
    const ready = item.probe?.installed && item.probe.authenticated !== false && item.availability.usable;
    return `${item.label}: ${ready ? "доступен" : item.availability.reason ?? item.probe?.detail ?? "недоступен"}${Number.isFinite(left) ? `, остаток квоты ${Math.max(0, Math.round(left))}%` : ", квота неизвестна"}`;
  }).join(" · ") || "сведений об исполнителях нет";
}

/** One press instead of two: hands the prepared order to the queue. The queue starts it at once when the executor is free. */
async function sendPrepared(apiBase: string, taskId: string): Promise<string> {
  const task = "/api/agent-ops/tasks/" + encodeURIComponent(taskId);
  const [{ recommendation }, { executors }] = await Promise.all([
    workshopRequest<{ recommendation: Recommendation }>(apiBase, task + "/dispatch/recommendation", {}, true, 45_000),
    workshopRequest<{ executors: AdvancedExecutorView[] }>(apiBase, "/api/agent-ops/advanced-executors", {}, true, 45_000)
  ]);
  const choice = automaticChoice(recommendation.recommended, loadChoice(), executors);
  if (!choice) throw new Error("Сейчас нет подходящего исполнителя.");
  await workshopRequest(apiBase, task + "/dispatch", { method: "POST",
    body: JSON.stringify({ ...choice, mode: "queue", requestKey: newRequestKey(taskId), timeoutMinutes: 90 }) }, true, 45_000);
  const executor = executors.find(item => item.id === choice.executor);
  return [executor?.label ?? choice.executor, executor?.models.find(item => item.id === choice.model)?.label ?? choice.model, choice.effort].filter(Boolean).join(" · ");
}

function ResultCard({ apiBase, task, taskLink, onSeen, fresh }: {
  fresh: boolean;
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
  return <details className="todayResult" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{task.title}{fresh ? <> <small className="todayFresh">новое</small></> : null}</summary>
    <WorkshopDataNotice data={result} />
    {details?.summary ? <p>{details.summary}</p> : null}
    {details?.changedFiles?.length ? <p>Изменено файлов {details.changedFiles.length}</p> : null}
    {open && details?.changedFiles?.length ? <ResultMedia apiBase={apiBase} taskId={task.id} names={details.changedFiles} /> : null}
    {details?.artifactPath ? <WorkshopDataNotice data={body} /> : null}
    {body.value?.text ? <><pre className="opsLog">{body.value.text}</pre>{body.value.truncated ? <p>Показано начало результата.</p> : null}</> : null}
    {open && hasToken && details?.changedFiles?.length ? <ResultFiles apiBase={apiBase} taskId={task.id} names={details.changedFiles} /> : null}
    {open && details?.changedFiles?.length ? <ResultChanges apiBase={apiBase} taskId={task.id} /> : null}
    {open && hasToken ? <ResultActions apiBase={apiBase} task={task} reviewId={(task.lastDecision as { id?: string } | undefined)?.id} /> : null}
    <a href={taskLink(task.id)}>Открыть поручение</a>
  </details>;
}

/** A new order. Folded until it is needed; a prepared text, a kept draft or a link to it opens it. */
export function NewOrder({ apiBase, owner, data, taskLink, preset }: {
  apiBase: string;
  owner: boolean;
  data: DataSnapshot<AgentOpsStatus>;
  taskLink: (id: string) => string;
  preset?: Preset;
}) {
  const [open, setOpen] = useState(() => Boolean(preset || readDraft().text.trim() || location.hash.startsWith("#today")));
  const [draft, setDraft] = useState(readDraft);
  const currentKey = useRef(draft.key);
  const latest = useRef(draft);
  const [incoming, setIncoming] = useState<Preset>();
  const [adding, setAdding] = useState(false);
  const addingRef = useRef(false);
  const [storageError, setStorageError] = useState("");
  const [showContext, setShowContext] = useState(false);
  const [sent, setSent] = useState(readSentOrders);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<string>();
  const [sentTo, setSentTo] = useState("");
  const [sendMode, setSendMode] = useState<"prepare" | "send">("prepare");
  function saveDraft(next: Draft) {
    currentKey.current = next.key;
    latest.current = next;
    setDraft(next);
    try { localStorage.setItem(draftKey, JSON.stringify(next)); setStorageError(""); }
    catch { setStorageError("Браузер не сохранил черновик. Не перезагружайте страницу."); }
  }
  const lastPreset = useRef<Preset>();
  useEffect(() => {
    if (!preset || preset === lastPreset.current) return;
    lastPreset.current = preset;
    setShowContext(false);
    setSaved("");
    setError("");
    setOpen(true);
    if (preset.text && draft.text.trim() && draft.text !== preset.text) setIncoming(preset);
    else {
      setIncoming(undefined);
      saveDraft({ ...draft, ...preset, text: preset.text ?? draft.text, key: crypto.randomUUID() });
    }
    requestAnimationFrame(() => document.getElementById("workshop-task-draft")?.focus());
  }, [draft, preset]);
  function changeDraft(next: Partial<Draft>) { saveDraft({ ...latest.current, ...next, key: crypto.randomUUID() }); }
  function acceptText(mode: "append" | "replace") {
    if (!incoming?.text) return;
    try {
      changeDraft({ ...incoming, text: mergePrompt(draft.text, incoming.text, mode) });
      setIncoming(undefined);
      setError("");
    } catch (reason) { setError((reason as Error).message); }
  }
  async function addFiles(files: File[]) {
    if (!files.length || sending || addingRef.current || !owner) return;
    addingRef.current = true;
    setAdding(true);
    setError("");
    try {
      const batch = await remember(latest.current.files ?? [], files);
      changeDraft({ files: [...(latest.current.files ?? []), ...batch] });
    } catch (reason) { setError((reason as Error).message || "Не удалось сохранить вложения."); }
    finally { setAdding(false); addingRef.current = false; }
  }
  function removeFile(id: string) {
    const items = latest.current.files ?? [];
    changeDraft({ files: items.filter(file => file.id !== id) });
    void forget(items.filter(file => file.id === id)).catch(() => setError("Браузер не удалил локальную копию вложения."));
  }
  const expectedResult = [draft.expectedResult?.trim(), draft.format?.trim() && "Формат — " + draft.format.trim()].filter(Boolean).join("\n");
  const doneCriteria = [...(draft.criteria ?? "").split("\n"), draft.review || ""].map(s => s.trim()).filter(Boolean);
  const conditions = [draft.format?.trim() && "Формат результата — " + draft.format.trim(), draft.review].filter(Boolean);
  const prompt = [draft.text.trim(), ...conditions].join("\n\n");
  async function submit(mode: "prepare" | "send") {
    if (!draft.text.trim() || sending || addingRef.current || incoming || !owner) return;
    setSending(true);
    setSendMode(mode);
    setError(""); setSaved(""); setSentTo("");
    try {
      if (expectedResult.length > 4000) throw Error("Сократите ожидаемый результат вместе с форматом до 4 000 символов.");
      const links = validLinks(draft.links);
      const deadline = draft.deadline ? new Date(draft.deadline) : undefined;
      if (deadline && !(deadline.getTime() > Date.now())) throw Error("Укажите будущую дату и время.");
      const attachments = await uploads(draft.files);
      const response = await workshopRequest<{ taskId: string }>(apiBase, "/api/agent-ops/handoff/prepare", {
        method: "POST",
        body: JSON.stringify({
          title: prompt.split("\n")[0].slice(0, 100), summary: prompt, prompt,
          source: "Мастерская · Задачи", idempotencyKey: draft.key, ...projectPayload(draft),
          runWhen: draft.runWhen, kind: draft.kind, priority: draft.priority, expectedResult: expectedResult || undefined, resultFormat: draft.format?.trim() || undefined, review: draft.strong ? "strong" : undefined,
          doneCriteria, deadline: deadline?.toISOString(),
          attachments: attachments.length ? attachments : undefined, links: links.length ? links : undefined,
        }),
      }, true, 45_000);
      if (!response.taskId) throw new Error("Сервер не вернул номер поручения.");
      setSaved(response.taskId);
      setSent(rememberOrder({ taskId: response.taskId, at: new Date().toISOString(), text: draft.text, projectId: draft.projectId, project: draft.project, workspace: draft.workspace }));
      if (currentKey.current === draft.key) {
        setShowContext(false);
        saveDraft({ text: "", key: crypto.randomUUID() });
        void forget(draft.files).catch(() => setError("Не удалось удалить локальную копию материалов."));
      }
      if (mode === "send") {
        // The order is already in the queue as prepared: a refusal here never loses it.
        try { setSentTo(await sendPrepared(apiBase, response.taskId)); }
        catch (reason) { setError(`Поручение сохранено, но отправка не подтверждена. ${humanError(reason)} Открой поручение и проверь исполнителя.`); }
      }
      window.dispatchEvent(new Event("snarkroute:agent-ops-changed"));
    } catch (reason) {
      setError(humanError(reason));
    } finally { setSending(false); }
  }
  return <details className="workshopDesk workshopFold" open={open} onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
    <summary>Новое поручение{!open && draft.text.trim() ? " · есть черновик" : ""}</summary>
    <form className="workshopDeskCard workshopCompose" style={{ gridColumn: "1 / -1" }} onSubmit={(event: FormEvent) => { event.preventDefault(); void submit("prepare"); }}
      onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDrop={event => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        void addFiles(Array.from(event.dataTransfer.files));
      }}
      onPaste={event => {
        if (!event.clipboardData.files.length) return;
        event.preventDefault();
        const files = Array.from(event.clipboardData.files).map(file => file.type.startsWith("image/")
          ? new File([file], "Вставка-" + crypto.randomUUID().slice(0, 8) + "." + file.type.slice(6), { type: file.type })
          : file);
        void addFiles(files);
      }}>
      <label htmlFor="workshop-task-draft">Что нужно сделать</label>
      <textarea id="workshop-task-draft" rows={4} maxLength={12000} placeholder="Опиши задачу своими словами" value={draft.text}
        disabled={sending} onChange={event => changeDraft({ text: event.target.value })} />
      {incoming && <div className="taskDraftDecision" role="group" aria-label="Текст из палитры">
        <strong>Уже есть черновик. Как использовать новый текст?</strong>
        <pre>{incoming.text}</pre>
        {incoming.project && <small>Выбран проект «{incoming.project}»</small>}
        <div className="taskMaterialActions">
          <button type="button" className="secretaryButton" onClick={() => acceptText("append")}>Добавить к черновику</button>
          <button type="button" className="secretaryButton" onClick={() => acceptText("replace")}>Заменить текст</button>
          <button type="button" className="secretaryButton" onClick={() => setIncoming(undefined)}>Отмена</button>
        </div>
      </div>}
      {storageError && <p role="alert">{storageError}</p>}
      {owner && <TaskAttachments items={draft.files ?? []} links={draft.links ?? ""} setLinks={links => changeDraft({ links })}
        loading={adding} disabled={adding || sending} add={batch => void addFiles(batch)} remove={removeFile} />}
      {draft.workspace && <div className="projectDraft">
        <span>Проект · {draft.project || draft.workspace} </span>
        <button className="secretaryButton" type="button" disabled={sending} onClick={() => {
          setShowContext(false); saveDraft({ ...detachProject(draft), key: crypto.randomUUID() });
        }}>Отвязать</button>
        {draft.projectId && owner ? <details open={showContext} onToggle={event => setShowContext(event.currentTarget.open)}>
          <summary>Что войдёт в поручение</summary>
          {showContext && <ProjectContext key={draft.projectId} apiBase={apiBase} link={draft} prompt={prompt} />}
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
          <label>Когда запускать из очереди <select value={draft.runWhen ?? ""} disabled={sending}
            onChange={event => changeDraft({ runWhen: event.target.value === "computer_free" ? "computer_free" : undefined })}>
            <option value="">Как только можно</option><option value="computer_free">Когда компьютер свободен (ночью)</option>
          </select></label>
          <label>Срок по местному времени <input type="datetime-local" value={draft.deadline ?? ""} disabled={sending}
            onChange={e => changeDraft({ deadline: e.target.value })} /></label>
          <label>Формат результата <input value={draft.format ?? ""} placeholder="Например, PNG или таблица XLSX" maxLength={160} disabled={sending}
            onChange={e => changeDraft({ format: e.target.value })} /></label>
          <label>Что проверить <select value={draft.review ?? ""} disabled={sending} onChange={e => changeDraft({ review: e.target.value })}>
            <option value="">По критериям приёмки</option>
            <option>Проверить результат и приложить подтверждение.</option>
            <option>Проверить результат, граничные случаи и регрессии. Приложить отчёт.</option>
          </select></label>
          <label>Кто проверяет <select value={draft.strong ? "strong" : ""} disabled={sending} onChange={event => changeDraft({ strong: event.target.value === "strong" || undefined })}>
            <option value="">Как решит Приёмщик</option><option value="strong">Сразу сильная модель по подписке</option></select></label>
          <label>Ожидаемый результат <input value={draft.expectedResult ?? ""} disabled={sending} maxLength={4000}
            onChange={event => changeDraft({ expectedResult: event.target.value })} /></label>
          <label>Критерии приёмки, по одному на строку <textarea value={draft.criteria ?? ""} disabled={sending} rows={3} maxLength={6000}
            onChange={event => changeDraft({ criteria: event.target.value })} /></label>
        </div>
      </details>
      <details className="taskDraftPreview">
        <summary>Предпросмотр поручения</summary>
        <pre>{prompt || "Введите текст поручения"}</pre>
        {expectedResult && <p>Ожидаемый результат — {expectedResult}</p>}
        {doneCriteria.length > 0 && <ul>{doneCriteria.map((item, index) => <li key={index}>{item}</li>)}</ul>}
        {draft.runWhen && <span>Из очереди начнётся в режиме «Компьютер свободен»</span>}
        {draft.deadline && <span>Срок — {new Date(draft.deadline).toLocaleString("ru-RU")}</span>}
        {draft.files?.map(file => <span key={file.id}>{file.name}</span>)}
        {draft.links && <pre>{draft.links}</pre>}
        {draft.projectId && <small>Источники проекта «{draft.project}» показаны в разделе «Что войдёт в поручение».</small>}
        {owner && data.value ? <span>Сейчас: {executorsNow(data.value.executors)}</span> : null}
        <small>«Подготовить к передаче» только сохраняет: исполнителя и модель выбираете вы. «Подготовить и отправить» сразу ставит поручение в очередь рекомендованному исполнителю. Запуск идёт по подписке, платные API поручению закрыты.</small>
      </details>
      <div className="opsActions">
        <button className="secretaryButton" type="submit" disabled={!owner || sending || adding || !!incoming || !draft.text.trim()}>{sending && sendMode === "prepare" ? "Сохраняю…" : "Подготовить к передаче"}</button>
        <button className="secretaryButton primary" type="button" disabled={!owner || sending || adding || !!incoming || !draft.text.trim()} onClick={() => void submit("send")}
          title="Сохранить и сразу поставить в очередь рекомендованному исполнителю">{sending && sendMode === "send" ? "Отправляю…" : "Подготовить и отправить"}</button>
      </div>
      {saved && !(sending && sendMode === "send") ? <p role="status">{sentTo ? <><a href={taskLink(saved)}>Поручение в очереди</a> · {sentTo}</> : <a href={taskLink(saved)}>{error ? "Открыть поручение" : "Поручение готово к передаче"}</a>}</p> : null}
      {error ? <p className="errorBanner" role="alert">{error}</p> : null}
      {owner && sent.length ? <details className="taskSentOrders"><summary>Прежние поручения ({sent.length})</summary>
        <ul>{sent.map(order => <li key={order.taskId}><a href={taskLink(order.taskId)}>{order.text.split("\n")[0]!.slice(0, 100)}</a> · {new Date(order.at).toLocaleString("ru-RU")}{order.project ? ` · ${order.project}` : ""}{" "}
          <button type="button" className="secretaryButton" disabled={sending} aria-label={"Взять текст: " + order.text.split("\n")[0]!.slice(0, 100)} onClick={() => {
            const next: Preset = { text: order.text, projectId: order.projectId, project: order.project, workspace: order.workspace };
            setSaved(""); setError("");
            if (draft.text.trim() && draft.text !== order.text) setIncoming(next); else changeDraft(next);
            document.getElementById("workshop-task-draft")?.focus();
          }}>Взять текст</button></li>)}</ul></details> : null}
    </form>
  </details>;
}

/** Accepted results, newest first; folded with the number of the ones not opened yet. */
export function LatestResults({ apiBase, data, taskLink }: { apiBase: string; data: DataSnapshot<AgentOpsStatus>; taskLink: (id: string) => string }) {
  const [onlyNew, setOnlyNew] = useState(false);
  const [seen, setSeen] = useState(readSeenResults);
  const markSeen = useCallback((id: string) => {
    setSeen(previous => {
      if (previous.includes(id)) return previous;
      const next = [...previous, id].slice(-200);
      try { localStorage.setItem(seenResultsKey, JSON.stringify(next)); } catch { /* optional persistence */ }
      return next;
    });
  }, []);
  const complete = data.value?.tasks.filter(task => task.state === "verified");
  const fresh = complete?.filter(task => !seen.includes(task.id)).length;
  return <details className="workshopDesk workshopFold">
    <summary>Последние результаты{fresh ? ` · новых ${fresh}` : ""}</summary>
      {data.state === "ready" && complete?.length === 0 ? <p>Принятых результатов в списке нет.</p> : null}
      {fresh ? <label><input type="checkbox" checked={onlyNew} onChange={event => setOnlyNew(event.target.checked)} /> Только непросмотренные ({fresh})</label> : complete?.length ? <p>Все результаты просмотрены.</p> : null}
      {complete ? complete.filter(task => !onlyNew || !fresh || !seen.includes(task.id)).slice(0, 6).sort((a, b) => Number(seen.includes(a.id)) - Number(seen.includes(b.id)))
        .map(task => <ResultCard key={task.id} apiBase={apiBase} task={task} taskLink={taskLink} onSeen={markSeen} fresh={!seen.includes(task.id)} />) : null}
        </details>;
}
