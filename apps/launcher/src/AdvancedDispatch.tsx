/**
 * D-28: the owner's handoff of one task to an advanced executor. Card in plain Russian, the technical prompt
 * (view, edit, copy), executor with quota bars, live model, effort, «Отправить исполнителю». No fallback, no retry:
 * a refusal shows its exact reason and the owner chooses again.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronDown, ClipboardCopy, LoaderCircle, Send, Square, Undo2 } from "lucide-react";
import {
  DISPATCH_STATE_LABELS, executorBadge, executorTooltip, loadChoice, newRequestKey, quotaBars, resolveChoice, saveChoice,
  type AdvancedExecutorView, type Choice
} from "./advancedDispatchModel";

type Request = <T>(path: string, init?: RequestInit) => Promise<T>;
type Dispatch = { id: string; executor: string; model: string; effort?: string; promptVersion: number; state: string; requestedAt: string; acceptedAt?: string; endedAt?: string;
  sessionId?: string; actualModel?: string; reason?: string; changedFiles?: string[]; attemptN?: number; by: string };
type RecommendationCandidate = { executor: string; label: string; model?: string; effort?: string; available: boolean; reason: string; quota?: AdvancedExecutorView["quota"] };
type Recommendation = { taskKind: string; reason: string; recommended?: RecommendationCandidate; nextCandidate?: RecommendationCandidate; candidates: RecommendationCandidate[] };
export type HandoffView = {
  localReport?: { path:string; text:string };
  proofPlan?: { revision:number; attempt:number } | null;
  taskId: string; status: { code: string; label: string }; manual: boolean;
  taskState?: string; reason?: string; result?: { summary?: string; changedFiles?: string[]; workdir?: string; branch?: string } | null;
  verification?: { decision: string; reason: string; nextStep?: string } | null;
  card: { title: string; summary?: string; why?: string; benefit?: string; expectedResult?: string; doneCriteria: string[]; priorityLabel: string; source?: string; missing: string[] };
  prompt: { text: string; version: number | null; generated: boolean; versions: Array<{ n: number; at: string; by: string; source: string; chars: number }> };
  dispatches: Dispatch[]; active: Dispatch | null; promptCopiedAt: string | null; workspace: string | null; worktree: unknown; isolation: string;
  permissions: { shell?: string; network?: boolean }; blocked: string | null; pauseRequestedAt?: string | null;
  queue?: { position: number; total: number; priority: number; reason: string; safeNow: boolean } | null; dependencies?: string[];
};

/** Custom listbox: each row's background carries the two quota bars (5 hours, week). Keyboard: arrows, Enter, Escape. */
export function ExecutorPicker({ executors, value, onChange, disabled }: { executors: AdvancedExecutorView[]; value?: string; onChange: (id: string) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(0);
  const listId = useId(), root = useRef<HTMLDivElement>(null);
  const items = executors.filter(view => view.enabled);
  const selected = items.find(view => view.id === value);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  const pick = (index: number) => { const item = items[index]; if (item) { onChange(item.id); setOpen(false); } };
  const keys = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) { setOpen(true); setCursor(Math.max(0, items.findIndex(item => item.id === value))); return; }
      setCursor(current => (current + (event.key === "ArrowDown" ? 1 : items.length - 1)) % Math.max(1, items.length));
    } else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); if (open) pick(cursor); else setOpen(true); }
    else if (event.key === "Escape") { setOpen(false); }
  };
  return <div className="dispatchPicker" ref={root}>
    <button type="button" className="dispatchPickerButton" aria-haspopup="listbox" aria-expanded={open} aria-controls={listId} disabled={disabled || !items.length}
      onClick={() => setOpen(current => !current)} onKeyDown={keys} title={selected ? executorTooltip(selected) : undefined}>
      {selected ? <ExecutorRow view={selected} /> : <span>{items.length ? "Выберите исполнителя" : "Нет включённых продвинутых исполнителей"}</span>}
      <ChevronDown aria-hidden />
    </button>
    {open ? <ul className="dispatchPickerList" role="listbox" id={listId} aria-label="Продвинутые исполнители" aria-activedescendant={`${listId}-${cursor}`}>
      {items.map((view, index) => <li key={view.id} id={`${listId}-${index}`} role="option" aria-selected={view.id === value}
        className={`${index === cursor ? "cursor" : ""} ${view.id === value ? "selected" : ""}`} title={executorTooltip(view)}
        onMouseEnter={() => setCursor(index)} onMouseDown={event => { event.preventDefault(); pick(index); }}>
        <ExecutorRow view={view} />
      </li>)}
    </ul> : null}
  </div>;
}

function ExecutorRow({ view }: { view: AdvancedExecutorView }) {
  const bars = quotaBars(view.quota), badge = executorBadge(view);
  return <span className="dispatchRow">
    <span className="dispatchBars" aria-hidden>{bars.map(bar => <span key={bar.id} className={`dispatchBar band-${bar.band}`}><span style={{ width: `${bar.width}%` }} /></span>)}</span>
    <span className="dispatchRowText">
      <strong>{view.label}</strong>
      <span className={`dispatchBadge tone-${badge.tone}`}>{badge.text}</span>
      <small>{bars.map(bar => bar.text).join(" · ")}{view.quota.exhausted && view.quota.resetsAt ? ` · сброс ${new Date(view.quota.resetsAt).toLocaleString("ru-RU", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" })}` : ""}</small>
    </span>
  </span>;
}

export function AdvancedDispatchPanel({ taskId, request, owner, onChanged }: { taskId: string; request: Request; owner: boolean; onChanged: () => void }) {
  const [view, setView] = useState<HandoffView>();
  const [executors, setExecutors] = useState<AdvancedExecutorView[]>([]);
  const [choice, setChoice] = useState<Choice>();
  const [proofText,setProofText] = useState("");
  useEffect(()=>setProofText(""),[taskId]);
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [isolation, setIsolation] = useState("");
  const [timeoutMinutes, setTimeoutMinutes] = useState(90);
  const [freehandGrant, setFreehandGrant] = useState(false);
  const [recommendation, setRecommendation] = useState<Recommendation>();

  const load = useCallback(async (refresh = false) => {
    const handoff = await request<HandoffView>(`/tasks/${encodeURIComponent(taskId)}/handoff`);
    setView(handoff);
    if(handoff.proofPlan?.attempt && handoff.blocked && !handoff.active && handoff.taskState==="paused" && owner) return;
    const [list, advice] = await Promise.all([
      request<{ executors: AdvancedExecutorView[] }>(`/advanced-executors${refresh ? "?refresh=1" : ""}`),
      request<{ recommendation: Recommendation }>(`/tasks/${encodeURIComponent(taskId)}/dispatch/recommendation${refresh ? "?refresh=1" : ""}`)
    ]);
    setExecutors(list.executors); setRecommendation(advice.recommendation);
    setChoice(current => current && list.executors.some(item => item.id === current.executor && item.enabled) ? current : resolveChoice(loadChoice(), list.executors));
  }, [request, taskId, owner]);

  useEffect(() => { void load().catch(reason => setError(String(reason instanceof Error ? reason.message : reason))); }, [load]);
  // While a dispatch is in flight the panel follows its receipt and end without a manual refresh.
  useEffect(() => {
    if (!view?.active) return;
    const timer = setInterval(() => { void load().catch(() => undefined); }, 4000);
    return () => clearInterval(timer);
  }, [view?.active, load]);

  const executor = executors.find(item => item.id === choice?.executor);
  const model = executor?.models.find(item => item.id === choice?.model);
  const promptText = draft ?? view?.prompt.text ?? "";
  const changedPrompt = draft !== undefined && draft !== view?.prompt.text;
  const freehand = choice?.executor === "freehand_cli";
  const canSend = owner && Boolean(view && executor && model && model.available && !view.blocked && !busy && !executor.blocker && (!freehand || freehandGrant));
  const canQueue = owner && Boolean(view && executor && executor.enabled && model && model.available && !view.blocked && !busy && executor.blocker?.kind !== "disabled" && executor.blocker?.kind !== "no_transport" && (!freehand || freehandGrant));

  const update = (next: Choice) => { setChoice(next); saveChoice(next); };
  const pickExecutor = (id: string) => { const next = resolveChoice({ ...loadChoice(), executor: id, model: id === choice?.executor ? choice.model : undefined }, executors); if (next) update(next); };
  const run = async (key: string, action: () => Promise<unknown>, done?: string) => {
    setBusy(key); setError(""); setNotice("");
    try { await action(); if (done) setNotice(done); await load(); onChanged(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); await load().catch(() => undefined); }
    finally { setBusy(""); }
  };

  const applyRecommendation = () => {
    const item = recommendation?.recommended;
    if (!item) return;
    const next = resolveChoice({ executor: item.executor, model: item.model, effort: item.effort }, executors);
    if (next) update(next);
  };

  const send = (mode: "now" | "queue") => run(mode, async () => {
    if (!choice || !executor || !model) return;
    const body = { executor: choice.executor, model: choice.model, effort: choice.effort, mode, requestKey: newRequestKey(taskId), timeoutMinutes,
      prompt: changedPrompt ? promptText : undefined, workspace: workspace.trim() || undefined, isolation: isolation || undefined,
      ...(freehand && freehandGrant ? { permissions: { shell: "workspace", network: true } } : {}) };
    const answer = await request<{ deduplicated: boolean; dispatch: Dispatch; reason: string }>(`/tasks/${encodeURIComponent(taskId)}/dispatch`, { method: "POST", body: JSON.stringify(body) });
    setDraft(undefined);
    setNotice(answer.deduplicated ? "Это поручение уже сохранено по этому ключу: второй запуск не создан." : mode === "queue"
      ? `Сохранено в очередь: ${executor.label} · ${model.label}${choice.effort ? ` · ${choice.effort}` : ""}. Запуск не начат; диспетчер проверит безопасный момент.`
      : `Запуск отправлен: ${executor.label} · ${model.label}${choice.effort ? ` · ${choice.effort}` : ""}. Ждём подтверждения приёма исполнителем.`);
  });

  const copy = () => run("copy", async () => {
    await navigator.clipboard.writeText(promptText);
    await request(`/tasks/${encodeURIComponent(taskId)}/handoff/copied`, { method: "POST", body: "{}" });
  }, "Промпт скопирован. Это не передача исполнителю: статус задачи не меняется.");

  const efforts = model?.efforts ?? [];
  const card = view?.card;
  const history = useMemo(() => [...(view?.dispatches ?? [])].reverse(), [view?.dispatches]);
  if (!view) return <div className="dispatchPanel">{error ? <p className="errorBanner" role="alert">{error}</p> : <p className="secretaryContext"><LoaderCircle className="spin" /> Загружаю карточку передачи…</p>}</div>;

  const plan=view.proofPlan;
  const report=view.localReport;
  if (owner && plan && plan.attempt>0 && view.blocked && !view.active && view.taskState==="paused") {
    const files=proofText.trim()?proofText.split("\n").map(p=>p.trim()).filter(Boolean):report?[report.path]:[];
    return <section className="dispatchPanel" style={{display:"grid",gap:16,overflowWrap:"anywhere"}}>
      <strong style={{fontSize:19}}>Исполнитель завершил работу. Результат не принят.</strong>
      {report ? <>
        <div>Локальный отчёт найден. Выбирать файлы вручную не нужно. Можно посмотреть отчёт бесплатно и закрыть это окно.</div>
        <details><summary>Посмотреть отчёт без расхода квоты</summary><pre style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{report.text}</pre></details>
      </> : <>
        <div role="status">Сервер не передал отчёт этой попытки. Если сервер запущен до обновления, перезапусти SnarkRoute целиком и открой проверку снова.</div>
        <button className="secretaryButton" type="button" disabled={!!busy} onClick={()=>void run("refresh",async()=>{})}>Обновить данные проверки</button>
      </>}
      <details><summary>Отчёт исполнителя и требования</summary><p style={{whiteSpace:"pre-wrap"}}>{view.result?.summary}</p><ol>{view.card.doneCriteria?.map((c,i)=><li key={i}>{c}</li>)}</ol></details>
      <details><summary>Другие файлы для проверки</summary>
        <div style={{display:"grid",gap:10,paddingTop:12}}>
          <label>Вместо отчёта можно указать файлы до 12 000 символов. Каждый путь с новой строки.
          <textarea style={{display:"block",width:"100%",boxSizing:"border-box"}} rows={3} value={proofText} onChange={e=>setProofText(e.target.value)}/></label>
          {view.result?.changedFiles?.map(path=><label key={path} style={{display:"flex",gap:8,alignItems:"baseline"}}><input type="checkbox" checked={proofText.split("\n").includes(path)} onChange={e=>setProofText([...proofText.split("\n").filter(p=>p && p!==path),...(e.target.checked?[path]:[])].join("\n"))}/><span>{path}</span></label>)}
        </div>
      </details>
      {!!files.length && <div style={{display:"grid",gap:10}}>
        <div>Приёмщик получит {proofText.trim()?"выбранные файлы ("+files.length+")":"только локальный отчёт из списка файлов"}. Оценка моделью может расходовать квоту. Исполнитель повторно не запустится. Проверь, что в материалах нет секретов.</div>
        <button type="button" className="secretaryButton primary" disabled={!!busy} onClick={()=>void run("proof",()=>request("/tasks/"+encodeURIComponent(taskId)+"/proof-files",{method:"POST",body:JSON.stringify({...plan,files})}),"Запрошена проверка сохранённого результата.")}>{busy==="proof"?"Отправляю…":"Передать Приёмщику без повторного запуска"}</button>
      </div>}
      {error && <p role="alert" className="errorBanner">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </section>;
  }
  return <div className="dispatchPanel">
    {view.proofPlan && owner && <section className="secretaryQuestion">
      <strong>{view.proofPlan.attempt ? "Проверка сохранённого результата без повторной генерации" : "До запуска укажи, что проверять"}</strong>
      {view.localReport && <><details><summary>Посмотреть локальный отчёт без расхода квоты</summary><pre style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{view.localReport.text}</pre></details>
        <button type="button" className="secretaryButton" onClick={()=>setProofText(view.localReport!.path)}>Выбрать локальный отчёт</button>
        <small>Отчёт содержит частичные результаты. Отправка на проверку не гарантирует приёмку.</small></>}
      <p>Содержимое выбранных файлов будет доступно проверяющей модели. Проверка может расходовать квоту. Не указывай секреты. Проверка кода не заменяет запуск тестов.</p>
      <label>Файлы до 12 000 символов каждый. По одному пути относительно рабочей папки на строку
        <textarea rows={3} value={proofText} onChange={e=>setProofText(e.target.value)} placeholder="src/example.ts" /></label>
      {view.result?.changedFiles?.map(path=><label key={path}><input type="checkbox" checked={proofText.split("\n").includes(path)} onChange={e=>setProofText([...proofText.split("\n").filter(p=>p && p!==path),...(e.target.checked?[path]:[])].join("\n"))}/>{path}</label>)}
      <button className="secretaryButton primary" type="button" disabled={!!busy || !proofText.trim()} onClick={()=>void run("proof",()=>request("/tasks/"+encodeURIComponent(taskId)+"/proof-files",{method:"POST",body:JSON.stringify({...view.proofPlan,files:proofText.split("\n").map(p=>p.trim()).filter(Boolean)})}),"Проверки сохранены. Исполнитель не запускался.")}>{view.proofPlan.attempt ? "Проверить без повторного запуска" : "Сохранить проверки"}</button>
    </section>}
    <p className="secretaryContext"><strong>Состояние: {view.status.label}</strong>{view.blocked ? ` · ${view.blocked}` : ""}</p>
    {view.reason && <p className="secretaryContext">{view.reason}</p>}
    {view.queue ? <div className="secretaryContext" role="status"><strong>Позиция в очереди: {view.queue.position} из {view.queue.total}</strong> · приоритет {view.queue.priority}<br />{view.queue.reason}</div> : null}
    {view.dependencies?.length ? <p className="secretaryContext">Зависимости: {view.dependencies.join(", ")} · старт после принятого результата.</p> : null}
    {recommendation ? <div className="dispatchRecommendation" role="status"><strong>Рекомендация router/лестницы</strong>: {recommendation.reason}
      {recommendation.recommended ? <><br />{recommendation.recommended.label} · {recommendation.recommended.model}{recommendation.recommended.effort ? ` · ${recommendation.recommended.effort}` : ""} · {recommendation.recommended.reason}
        <button type="button" className="linkButton" disabled={Boolean(busy)} onClick={applyRecommendation}>Выбрать рекомендацию</button></> : null}
      {recommendation.nextCandidate ? <small><br />Следующий кандидат: {recommendation.nextCandidate.label} · {recommendation.nextCandidate.model ?? "модель не доступна"} · {recommendation.nextCandidate.reason}</small> : null}
    </div> : null}
    {view.result && <details className="dispatchHistory" open={view.status.code === "rework"}><summary>Отчёт исполнителя (не подтверждение приёмки)</summary><p style={{whiteSpace:"pre-wrap"}}>{view.result.summary}</p>{view.result.workdir && <p>Рабочая папка: {view.result.workdir}</p>}{view.result.branch && <p>Ветка: {view.result.branch}</p>}{view.result.changedFiles?.length ? <p>Изменены: {view.result.changedFiles.join(", ")}</p> : null}</details>}
    {view.verification && <div className="secretaryContext"><strong>Решение Приёмщика: {view.verification.decision === "accept" ? "Принято" : "Не принято"}</strong><p>{view.verification.reason}</p>{view.verification.nextStep && <p>Следующий шаг: {view.verification.nextStep}</p>}</div>}
    {card ? <dl className="dispatchCard">
      <dt>Что сделать</dt><dd>{card.summary || card.title}</dd>
      {card.why ? <><dt>Зачем</dt><dd>{card.why}</dd></> : null}
      {card.benefit ? <><dt>Что это даст</dt><dd>{card.benefit}</dd></> : null}
      {card.expectedResult ? <><dt>Ожидаемый результат</dt><dd>{card.expectedResult}</dd></> : null}
      {card.doneCriteria.length ? <><dt>Готово, когда</dt><dd><ul>{card.doneCriteria.map((line, index) => <li key={index}>{line}</li>)}</ul></dd></> : null}
      <dt>Приоритет</dt><dd>{card.priorityLabel}{card.source ? ` · источник: ${card.source}` : ""}</dd>
      {card.missing.length ? <><dt>Не указано</dt><dd className="dispatchMissing">{card.missing.join(", ")}</dd></> : null}
    </dl> : null}

    <details className="dispatchPrompt">
      <summary>Технический промпт · {view.prompt.version ? `версия ${view.prompt.version}` : "черновик системы"}{view.prompt.generated ? " (собран из задачи)" : ""}{view.promptCopiedAt ? ` · скопирован ${new Date(view.promptCopiedAt).toLocaleString("ru-RU")}` : ""}</summary>
      <textarea value={promptText} readOnly={!owner} onChange={event => setDraft(event.target.value)} rows={16} spellCheck={false} aria-label="Технический промпт" />
      <div className="opsActions">
        <button type="button" className="secretaryButton" disabled={!promptText || Boolean(busy)} onClick={() => void copy()}><ClipboardCopy /> Скопировать</button>
        {owner ? <button type="button" className="secretaryButton" disabled={!changedPrompt || Boolean(busy)} onClick={() => void run("save", async () => { await request(`/tasks/${encodeURIComponent(taskId)}/handoff/prompt`, { method: "PUT", body: JSON.stringify({ text: promptText }) }); setDraft(undefined); }, "Новая версия промпта сохранена.")}>Сохранить версию</button> : null}
        {owner && changedPrompt ? <button type="button" className="secretaryButton" onClick={() => setDraft(undefined)}><Undo2 /> Вернуть</button> : null}
        {owner && view.dispatches.length ? <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void run("continuation", () => request(`/tasks/${encodeURIComponent(taskId)}/handoff/continuation`, { method: "POST", body: "{}" }), "Промпт продолжения собран из сделанной работы и сохранён новой версией.")}>Промпт продолжения</button> : null}
      </div>
      {view.prompt.versions.length > 1 ? <small className="secretaryContext">Версии: {view.prompt.versions.map(item => `${item.n} (${item.source}, ${item.by})`).join(" · ")}</small> : null}
    </details>

    {owner ? <div className="dispatchControls">
      <label className="dispatchField"><span>Исполнитель</span><ExecutorPicker executors={executors} value={choice?.executor} onChange={pickExecutor} disabled={Boolean(busy)} /></label>
      <label className="dispatchField"><span>Модель</span>
        <select value={choice?.model ?? ""} disabled={!executor || Boolean(busy)} onChange={event => { const next = executor?.models.find(item => item.id === event.target.value); if (choice && next) update({ ...choice, model: next.id, effort: next.defaultEffort && next.efforts.includes(next.defaultEffort) ? next.defaultEffort : undefined }); }}>
          {executor?.models.map(item => <option key={item.id} value={item.id} disabled={!item.available} title={item.description ?? item.reason}>{item.label}{item.available ? "" : ` — ${item.reason ?? "недоступна"}`}</option>)}
        </select>
        {executor?.modelsError ? <small className="dispatchMissing">Список моделей: {executor.modelsError}</small> : null}
      </label>
      {efforts.length ? <label className="dispatchField"><span>Уровень рассуждения</span>
        <select value={choice?.effort ?? ""} disabled={Boolean(busy)} onChange={event => choice && update({ ...choice, effort: event.target.value || undefined })}>
          <option value="">по умолчанию модели</option>
          {efforts.map(level => <option key={level} value={level}>{level}</option>)}
        </select></label> : null}
      {freehand ? <label className="dispatchField"><span><input type="checkbox" checked={freehandGrant} onChange={event => setFreehandGrant(event.target.checked)} /> Разрешаю Freehand Bash в выбранной папке и доступ к сети для этой отправки</span><small>Контейнер использует подписку ChatGPT. Не отправляй папки с секретами; действия во внешних сервисах не поддерживаются.</small></label> : null}
      <details className="dispatchMore"><summary>Рабочая папка и права</summary>
        <label className="dispatchField"><span>Рабочая папка (пусто — как в задаче: {view.workspace ?? "не задана"})</span><input type="text" value={workspace} onChange={event => setWorkspace(event.target.value)} placeholder="Y:\Процесс\…" /></label>
        <label className="dispatchField"><span>Изоляция</span><select value={isolation} onChange={event => setIsolation(event.target.value)}>
          <option value="">как в задаче ({view.isolation})</option><option value="worktree">отдельная ветка (worktree)</option><option value="shared">прямо в папке</option></select></label>
        <label className="dispatchField"><span>Предел времени, мин</span><input type="number" min={5} max={480} value={timeoutMinutes} onChange={event => setTimeoutMinutes(Math.max(5, Math.min(480, Number(event.target.value) || 90)))} /></label>
      </details>
      {executor?.blocker ? <p className="dispatchMissing" role="status">{executor.label}: {executor.blocker.reason}</p> : null}
      {executor?.automationNote ? <small className="secretaryContext">{executor.automationNote}</small> : null}
      <div className="opsActions">
        <button type="button" className="secretaryButton primary" disabled={!canSend} onClick={() => void send("now")}>{busy === "now" ? <LoaderCircle className="spin" /> : <Send />} Запустить сейчас</button>
        <button type="button" className="secretaryButton" disabled={!canQueue} onClick={() => void send("queue")}>{busy === "queue" ? <LoaderCircle className="spin" /> : <Send />} В очередь</button>
        <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void run("refresh", () => load(true))}>Обновить квоты</button>
        {!view.pauseRequestedAt && view.status.code === "scheduled" ? <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void run("pause", () => request(`/tasks/${encodeURIComponent(taskId)}/pause`, { method: "POST", body: "{}" }), "Очередь поставлена на паузу.")}>Пауза</button> : null}
        {view.pauseRequestedAt ? <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void run("resume", () => request(`/tasks/${encodeURIComponent(taskId)}/resume`, { method: "POST", body: "{}" }), "Проверка очереди возобновлена.")}>Продолжить очередь</button> : null}
        {!['verified', 'cancelled'].includes(view.status.code) ? <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void run("cancel", () => request(`/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST", body: "{}" }), "Задача отменена.")}>Отменить</button> : null}
        {view.active && !view.active.acceptedAt ? <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void run("withdraw", () => request(`/tasks/${encodeURIComponent(taskId)}/dispatch/withdraw`, { method: "POST", body: "{}" }), "Отправка отозвана до приёма.")}><Undo2 /> Отозвать</button> : null}
        {view.active?.acceptedAt ? <button type="button" className="secretaryButton" disabled={Boolean(busy)} onClick={() => void run("stop", () => request(`/tasks/${encodeURIComponent(taskId)}/dispatch/stop`, { method: "POST", body: "{}" }), "Попытка остановлена; задача снова ждёт решения.")}><Square /> Остановить</button> : null}
      </div>
    </div> : <p className="secretaryContext">Отправлять исполнителю может только владелец (вход в Мастерскую).</p>}
    {notice ? <p className="secretaryContext" role="status">{notice}</p> : null}
    {error ? <p className="errorBanner" role="alert">{error}</p> : null}

    {history.length ? <details className="dispatchHistory" open={Boolean(view.active)}><summary>Попытки передачи ({history.length})</summary><ol>
      {history.map(item => <li key={item.id}>
        <strong>{DISPATCH_STATE_LABELS[item.state] ?? item.state}</strong> · {item.executor} · {item.model}{item.effort ? ` · ${item.effort}` : ""} · промпт v{item.promptVersion}
        {item.actualModel && item.actualModel !== item.model ? ` · фактическая модель ${item.actualModel}` : ""}
        <br /><small>отправлено {new Date(item.requestedAt).toLocaleString("ru-RU")}{item.acceptedAt ? ` · принято ${new Date(item.acceptedAt).toLocaleTimeString("ru-RU")}` : ""}{item.sessionId ? ` · сессия ${item.sessionId}` : ""}{item.endedAt ? ` · завершено ${new Date(item.endedAt).toLocaleTimeString("ru-RU")}` : ""}</small>
        {item.reason ? <p>{item.reason}</p> : null}
        {item.changedFiles?.length ? <small>Изменены: {item.changedFiles.slice(0, 20).join(", ")}</small> : null}
      </li>)}
    </ol></details> : null}
  </div>;
}

/** Owner settings of the list: add a catalog executor, switch it on/off, remove it. Status is three facts. */
export function AdvancedExecutorsSettings({ request, owner }: { request: Request; owner: boolean }) {
  const [executors, setExecutors] = useState<AdvancedExecutorView[]>([]);
  const [candidates, setCandidates] = useState<Array<{ id: string; label: string }>>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const answer = await request<{ executors: AdvancedExecutorView[]; candidates: Array<{ id: string; label: string }> }>("/advanced-executors");
    setExecutors(answer.executors); setCandidates(answer.candidates);
  }, [request]);
  useEffect(() => { void load().catch(reason => setError(reason instanceof Error ? reason.message : String(reason))); }, [load]);
  const change = (id: string, action: string) => { setBusy(true); setError(""); void request(`/advanced-executors/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ action }) })
    .then(load).catch(reason => setError(reason instanceof Error ? reason.message : String(reason))).finally(() => setBusy(false)); };
  return <div className="dispatchSettings">
    {executors.map(view => <div key={view.id} className="opsExecutor" title={executorTooltip(view)}>
      <ExecutorRow view={view} />
      <small>зарегистрирован · {view.connected ? "подключён" : "не подключён"} · {view.available ? "доступен" : "недоступен"} · моделей: {view.models.length}</small>
      {owner ? <div className="opsActions">
        <button type="button" className="secretaryButton" disabled={busy} onClick={() => change(view.id, view.enabled ? "disable" : "enable")}>{view.enabled ? "Отключить" : "Включить"}</button>
        <button type="button" className="secretaryButton" disabled={busy} onClick={() => change(view.id, "remove")}>Убрать из списка</button>
      </div> : null}
    </div>)}
    {owner && candidates.length ? <label className="dispatchField"><span>Добавить из каталога</span>
      <select value="" disabled={busy} onChange={event => event.target.value && change(event.target.value, "add")}>
        <option value="">— выбрать —</option>{candidates.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select></label> : null}
    {error ? <p className="errorBanner" role="alert">{error}</p> : null}
  </div>;
}
