import { useState } from "react";
import type { JudgeExecutor, JudgeOptions, JudgePick, JudgeSettings } from "../../server/src/agent-ops/acceptance-judge";
import { ownerHeaders } from "./ownerSession";
import { humanError } from "./workshopResource";

const NAMES: Record<JudgeExecutor, string> = { claude_code: "Claude", codex_cli: "ChatGPT", gemini_free: "Gemini" };
const GROUPS: Record<JudgeExecutor, string> = { claude_code: "Claude по подписке", codex_cli: "ChatGPT по подписке", gemini_free: "Gemini бесплатно" };
const key = (pick: JudgePick | null) => pick ? `${pick.executor}|${pick.model}` : "";
export function judgeLabel(pick: JudgePick | null, options?: JudgeOptions) {
  if (!pick) return "как решит Приёмщик";
  return `${NAMES[pick.executor]} · ${options?.[pick.executor].models.find(model => model.id === pick.model)?.label ?? pick.model}${pick.effort ? ` · ${pick.effort}` : ""}`;
}

function PickSelect({ title, empty, value, options, disabled, onChange }: { title: string; empty: string; value: JudgePick | null; options: JudgeOptions; disabled: boolean; onChange: (pick: JudgePick | null) => void }) {
  const model = value ? options[value.executor].models.find(item => item.id === value.model) : undefined;
  return <><label><span>{title}</span><select value={key(value)} disabled={disabled} onChange={event => {
    const [executor, id] = event.target.value.split("|") as [JudgeExecutor, string];
    onChange(id ? { executor, model: id } : null);
  }}>
    <option value="">{empty}</option>
    {value && !model ? <option value={key(value)}>{judgeLabel(value)} — сейчас нет в списке</option> : null}
    {(Object.keys(GROUPS) as JudgeExecutor[]).map(id => <optgroup key={id} label={`${GROUPS[id]}${options[id].error ? ` — список недоступен: ${options[id].error}` : ""}`}>
      {options[id].models.map(item => <option key={item.id} value={`${id}|${item.id}`} disabled={!item.available && key(value) !== `${id}|${item.id}`}>{item.label}{item.available ? "" : " — недоступна"}</option>)}</optgroup>)}
  </select></label>
    {model && !model.available ? <small>{model.reason ?? "Сейчас недоступна."}</small> : null}
    {value && model?.efforts.length ? <label><span>Уровень рассуждения</span><select value={value.effort ?? ""} disabled={disabled} onChange={event => onChange({ executor: value.executor, model: value.model, ...(event.target.value ? { effort: event.target.value } : {}) })}>
      <option value="">по умолчанию модели{model.defaultEffort ? ` (${model.defaultEffort})` : ""}</option>{model.efforts.map(level => <option key={level} value={level}>{level}</option>)}</select></label> : null}</>;
}

/** D-32: who accepts finished work. The live model lists are read only when the block is opened. */
export function JudgePanel({ apiBase, owner, initial }: { apiBase: string; owner: boolean; initial?: JudgeSettings }) {
  const [saved, setSaved] = useState<JudgeSettings>(), [draft, setDraft] = useState<JudgeSettings>(), [options, setOptions] = useState<JudgeOptions>();
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  async function request(body?: JudgeSettings) {
    const response = await fetch(`${apiBase}/api/agent-ops/acceptance-judge`, { method: body ? "PUT" : "GET", headers: { ...await ownerHeaders(), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000) });
    const result = await response.json() as { settings: JudgeSettings; options?: JudgeOptions; error?: string };
    if (!response.ok) throw new Error(result.error || "Выбор судьи не сохранён.");
    return result;
  }
  async function run(body?: JudgeSettings) {
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await request(body);
      setSaved(result.settings); setDraft(result.settings); if (result.options) setOptions(result.options);
      if (body) setNotice("Сохранено. Действует со следующей проверки.");
    } catch (reason) { setError(humanError(reason)); } finally { setBusy(false); }
  }
  const shown = saved ?? initial;
  const change = (update: Partial<JudgeSettings>) => { setDraft(current => { const next = { ...current!, ...update }; return next.main ? next : { ...next, reserve: null }; }); setNotice(""); };
  return <details className="judgePanel" onToggle={event => { if (event.currentTarget.open && !options && !busy && owner) void run(); }}>
    <summary>Судья: {shown ? judgeLabel(shown.main, options) : "…"}{shown?.reserve ? `; запасной ${judgeLabel(shown.reserve, options)}` : ""}</summary>
    {!owner ? <p>Судью выбирает владелец.</p> : !draft || !options ? <p role="status">{busy ? "Читаю списки моделей…" : null}</p> : <>
      <PickSelect title="Основной" empty="Как решит Приёмщик" value={draft.main} options={options} disabled={busy} onChange={main => change({ main })} />
      {draft.main ? <>
        <PickSelect title="Запасной" empty="Без запасного" value={draft.reserve} options={options} disabled={busy} onChange={reserve => change({ reserve })} />
        <label><span>Если они заняты</span><select value={draft.whenBusy} disabled={busy} onChange={event => change({ whenBusy: event.target.value as JudgeSettings["whenBusy"] })}>
          <option value="auto">Пусть судит другая модель</option><option value="wait">Ждать, другим не отдавать</option></select></label>
        <small>Если работу делала модель той же фирмы, что и основной судья, первым судит запасной. Подписку судья берёт сверх ползунков, до настоящего лимита. Снятая галочка Codex или Claude выключает и его.</small>
      </> : null}
      {[draft.main, draft.reserve].some(pick => pick?.executor === "gemini_free") ? <small>Бесплатный Gemini: Google может использовать присланный код и тексты для обучения.</small> : null}
      <button type="button" className="secretaryButton" disabled={busy || JSON.stringify(draft) === JSON.stringify(saved)} onClick={() => void run(draft)}>{busy ? "Сохраняю…" : "Сохранить"}</button>
    </>}
    {notice ? <p role="status">{notice}</p> : null}
    {error ? <p className="opsQuotaError" role="alert">{error}{options ? null : <button type="button" onClick={() => void run()}>Повторить</button>}</p> : null}
  </details>;
}
