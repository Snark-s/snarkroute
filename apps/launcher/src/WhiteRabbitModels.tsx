import { useCallback, useEffect, useState } from "react";
import { humanError } from "./workshopResource";

type Provider = "codex-subscription" | "claude-subscription";
type Pick = { provider: Provider; model: string; effort?: string };
type LiveModel = { id: string; label: string; efforts: string[]; defaultEffort?: string; available: boolean; reason?: string; resolvedModel?: string };
export type RabbitRole = "drafts" | "triage";
export type RabbitModelsView = { choices: Record<RabbitRole, Pick | null>; defaults: Record<RabbitRole, Pick>; options: Record<Provider, { models: LiveModel[]; error?: string }> };
export type RabbitRequest = <T>(suffix?: string, body?: unknown, method?: string) => Promise<T>;

export const PROVIDER_NAMES: Record<string, string> = { "codex-subscription": "ChatGPT", "claude-subscription": "Claude", chatgpt_subscription: "ChatGPT" };
const ROLES: Array<{ id: RabbitRole; title: string; note: string }> = [
  { id: "drafts", title: "Пишет заявки", note: "CV, биография, стейтмент, концепция, ответы формы." },
  { id: "triage", title: "Разбирает опенколлы", note: "Сообщения из Telegram и присланные ссылки." }
];
export function pickLabel(view: RabbitModelsView, pick: Pick) {
  const label = view.options[pick.provider].models.find(item => item.id === pick.model)?.label ?? pick.model;
  return `${PROVIDER_NAMES[pick.provider]} · ${label}${pick.effort ? ` · ${pick.effort}` : ""}`;
}

function RoleModel({ role, view, onSave }: { role: typeof ROLES[number]; view: RabbitModelsView; onSave: (role: RabbitRole, choice: Pick | null) => Promise<void> }) {
  const saved = view.choices[role.id], fallback = view.defaults[role.id];
  const [key, setKey] = useState(""), [effort, setEffort] = useState(""), [busy, setBusy] = useState(false), [message, setMessage] = useState("");
  useEffect(() => { setKey(saved ? `${saved.provider}|${saved.model}` : ""); setEffort(saved?.effort ?? ""); }, [saved]);
  const [provider, model] = key ? key.split("|") as [Provider, string] : [undefined, undefined];
  const selected = provider ? view.options[provider].models.find(item => item.id === model) : undefined;
  const lost = provider && !selected;
  const same = key === (saved ? `${saved.provider}|${saved.model}` : "") && effort === (saved?.effort ?? "");
  const save = async () => {
    setBusy(true); setMessage("");
    try { await onSave(role.id, provider && model ? { provider, model, ...(effort ? { effort } : {}) } : null); setMessage("Сохранено."); }
    catch (reason) { setMessage(humanError(reason)); } finally { setBusy(false); }
  };
  return <div className="rabbitModel" role="group" aria-label={role.title}>
    <strong>{role.title}</strong><small>{role.note}</small>
    <label><span>Модель</span><select value={key} disabled={busy} onChange={event => { setKey(event.target.value); setEffort(""); setMessage(""); }}>
      <option value="">По умолчанию: {pickLabel(view, fallback)}</option>
      {lost ? <option value={key}>{model} — сейчас нет в списке</option> : null}
      {(Object.keys(view.options) as Provider[]).map(id => <optgroup key={id} label={`${PROVIDER_NAMES[id]} по подписке${view.options[id].error ? ` — список недоступен: ${view.options[id].error}` : ""}`}>
        {view.options[id].models.map(item => <option key={item.id} value={`${id}|${item.id}`}>{item.label}{item.resolvedModel ? ` (${item.resolvedModel})` : ""}{item.available ? "" : ` — недоступна${item.reason ? `: ${item.reason}` : ""}`}</option>)}</optgroup>)}
    </select></label>
    {selected?.efforts.length ? <label><span>Уровень рассуждения</span><select value={effort} disabled={busy} onChange={event => { setEffort(event.target.value); setMessage(""); }}>
      <option value="">по умолчанию модели{selected.defaultEffort ? ` (${selected.defaultEffort})` : ""}</option>{selected.efforts.map(level => <option key={level} value={level}>{level}</option>)}</select></label> : null}
    <div className="rabbitModelSave"><button type="button" disabled={busy || same} onClick={() => void save()}>Сохранить</button>{message ? <small role="status">{message}</small> : null}</div>
  </div>;
}

/** The owner picks who writes and who sorts, from the same live lists as in Tech Radar. */
export function RabbitModelsPanel({ request, onView }: { request: RabbitRequest; onView?: (view: RabbitModelsView) => void }) {
  const [view, setView] = useState<RabbitModelsView>(), [error, setError] = useState("");
  const load = useCallback(async () => { const next = await request<RabbitModelsView>("/models"); setView(next); setError(""); onView?.(next); }, [request, onView]);
  useEffect(() => { void load().catch(reason => setError(humanError(reason))); }, [load]);
  const save = async (role: RabbitRole, choice: Pick | null) => { await request("/models", { role, choice }, "PUT"); await load(); };
  if (!view) return error ? <p className="errorBanner" role="alert">Список моделей не прочитан: {error}</p> : null;
  return <details className="rabbitModels"><summary>Модели · заявки: {pickLabel(view, view.choices.drafts ?? view.defaults.drafts)}; разбор: {pickLabel(view, view.choices.triage ?? view.defaults.triage)}</summary>
    <div className="rabbitModelGrid">{ROLES.map(role => <RoleModel key={role.id} role={role} view={view} onSave={save} />)}</div>
    <small>Если подписка выбранной модели закрыта, работа ждёт. Другой моделью и платным API она не подменяется. Краткий пересказ на карточке делает бесплатная локальная модель.</small>
  </details>;
}
