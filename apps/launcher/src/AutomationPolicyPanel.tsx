import { useEffect, useRef, useState } from "react";
import type { AutomationPolicyUpdate, QuotaLedger } from "../../server/src/agent-ops/quota-ledger";
import { ownerHeaders } from "./ownerSession";
import { usePanelPolling } from "./workshopActivity";

export type AutomationPolicy = ReturnType<QuotaLedger["automationPolicy"]>;
function merge(a: AutomationPolicyUpdate, b: AutomationPolicyUpdate): AutomationPolicyUpdate {
  return { ...a, ...b, subscriptions: { ...a.subscriptions, ...b.subscriptions, ...(a.subscriptions?.codex || b.subscriptions?.codex ? { codex: { ...a.subscriptions?.codex, ...b.subscriptions?.codex } } : {}), ...(a.subscriptions?.claude || b.subscriptions?.claude ? { claude: { ...a.subscriptions?.claude, ...b.subscriptions?.claude } } : {}) } };
}
const date = (value: string | null) => value ? new Date(value).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" }) : "неизвестно";

export function AutomationPolicyPanel({ apiBase, owner, initialPolicy, compact = false }: { apiBase: string; owner: boolean; initialPolicy?: AutomationPolicy; compact?: boolean }) {
  const [policy, setPolicy] = useState(initialPolicy), [edits, setEdits] = useState<AutomationPolicyUpdate>({});
  const [saving, setSaving] = useState(false), [saveError, setError] = useState(""), [notice, setNotice] = useState("");
  const [readError, setReadError] = useState("");
  const error = saveError || readError;
  const alive = useRef(true), busy = useRef(false), pending = useRef<AutomationPolicyUpdate>({}), timer = useRef<ReturnType<typeof setTimeout>>(), revision = useRef(initialPolicy?.revision ?? -1), flushRef = useRef<() => void>(() => undefined);
  const accept = (next: AutomationPolicy) => { if (next.revision >= revision.current) { revision.current = next.revision; setPolicy(next); } };
  async function request(body?: AutomationPolicyUpdate, signal?: AbortSignal): Promise<AutomationPolicy> {
    const timeout = AbortSignal.timeout(20_000);
    const response = await fetch(`${apiBase}/api/agent-ops/automation-policy`, { method: body ? "PUT" : "GET", headers: { ...await ownerHeaders(), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    const result = await response.json() as { policy: AutomationPolicy; error?: string };
    if (!response.ok) throw new Error(result.error || "Не удалось сохранить политику автоматической работы.");
    return result.policy;
  }
  async function flush() {
    if (busy.current || !owner || !Object.keys(pending.current).length) return;
    const update = pending.current; pending.current = {}; busy.current = true;
    if (alive.current) { setSaving(true); setError(""); setNotice(""); }
    let succeeded = false;
    try {
      const next = await request(update);
      succeeded = true;
      if (alive.current) { accept(next); setReadError(""); setEdits(pending.current); setNotice("Сохранено на сервере. Очередь пересматривается по новой политике."); }
      window.dispatchEvent(new Event("snarkroute:agent-ops-changed"));
    } catch (reason) {
      pending.current = merge(update, pending.current);
      if (alive.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally { busy.current = false; if (alive.current) setSaving(false); if (succeeded && Object.keys(pending.current).length) void flush(); }
  }
  flushRef.current = () => { void flush(); };
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; clearTimeout(timer.current); flushRef.current(); };
  }, [apiBase]);
  // Leaving the panel cancels reads only. Pending edits retain their own save lifecycle.
  usePanelPolling(async signal => {
    try {
      const next = await request(undefined, signal);
      if (!signal.aborted) { accept(next); setReadError(""); }
    } catch (reason) {
      if (!signal.aborted) setReadError(reason instanceof Error ? reason.message : String(reason));
      throw reason;
    }
  }, 15_000);
  function change(update: AutomationPolicyUpdate, immediate = false) {
    pending.current = merge(pending.current, update); setEdits(current => merge(current, update)); setNotice("");
    clearTimeout(timer.current); timer.current = setTimeout(() => flushRef.current(), immediate ? 0 : 350);
  }
  if (!policy) return <section className="automationPolicy"><h3>Лимиты подписочных агентов</h3><p role="status">{error || "Загружаю сохранённую политику…"}</p></section>;
  if (compact) return <section className="opsQuotaControls" aria-label="Настройка лимитов подписочных агентов">
    <fieldset disabled={!owner || saving}>
      {(["codex", "claude"] as const).map(family => {
        const current = policy.subscriptions[family], draft = edits.subscriptions?.[family], title = family === "codex" ? "Codex CLI" : "Claude Code";
        return <div className="opsQuotaSubscription" key={family}>
          <label className="opsQuotaEnable"><input type="checkbox" aria-label={`Разрешить автоматическую работу ${title}`} checked={draft?.enabled ?? current.enabled} onChange={event => change({ subscriptions: { [family]: { enabled: event.target.checked } } }, true)} />{family === "codex" ? "Codex" : "Claude"}</label>
          {([{ key: "fiveHourPercent", id: "five_hour", label: "5 часов", name: "Пятчасовой лимит" }, { key: "weeklyPercent", id: "week", label: "Неделя", name: "Недельный лимит" }] as const).map(window => {
            const value = draft?.[window.key] ?? current[window.key], id = `card-automation-${family}-${window.id}`;
            return <div className="opsQuotaSlider" key={window.id}>
              <label htmlFor={id}>{window.label}</label><input id={id} aria-label={`${title}: ${window.name}`} type="range" min={0} max={100} step={1} value={value} onChange={event => change({ subscriptions: { [family]: { [window.key]: Number(event.target.value) } } })} /><strong>{value}%</strong>
            </div>;
          })}
        </div>;
      })}
    </fieldset>
    <p className="opsQuotaSave" role="status">{saving ? "Сохраняю…" : !owner ? "Войдите как владелец" : notice ? "Сохранено" : "Сохраняется автоматически"}</p>
    {error ? <p className="opsQuotaError" role="alert">{error}{owner && Object.keys(pending.current).length ? <button type="button" disabled={saving} onClick={() => void flush()}>Повторить</button> : null}</p> : null}
  </section>;
  return <section id="automation-policy" className="automationPolicy" aria-label="Управление лимитами подписочных агентов">
    <h3>Лимиты подписочных агентов</h3>
    <p className="secretaryContext">Максимальная доля реального лимита, доступная автоматическим агентам. 100% снимает дополнительный резерв SnarkRoute; ограничения провайдера сохраняются.</p>
    <fieldset disabled={!owner || saving} className="automationControls">
      <div className="automationSubscriptions">{(["codex", "claude"] as const).map(family => {
        const current = policy.subscriptions[family], draft = edits.subscriptions?.[family], title = family === "codex" ? "Codex CLI" : "Claude Code";
        return <article className="automationSubscription" key={family}><h4>{title}</h4>
          <label className="automationSwitch"><input type="checkbox" checked={draft?.enabled ?? current.enabled} onChange={event => change({ subscriptions: { [family]: { enabled: event.target.checked } } }, true)} /> Разрешить автоматическую работу {title}</label>
          {([{ id: "five_hour", key: "fiveHourPercent", name: "Пятчасовой лимит" }, { id: "week", key: "weeklyPercent", name: "Недельный лимит" }] as const).map(window => {
            const value = draft?.[window.key] ?? current[window.key], report = current.windows[window.id];
            return <div className="automationWindow" key={window.id}>
              <label htmlFor={`automation-${family}-${window.id}`}>{window.name}: <strong>{value}%</strong></label>
              <input id={`automation-${family}-${window.id}`} aria-label={`${title}: ${window.name}`} type="range" min={0} max={100} step={1} value={value} onChange={event => change({ subscriptions: { [family]: { [window.key]: Number(event.target.value) } } })} />
              <p>Расход: {report.usedPercent === null ? "неизвестен" : `${report.usedPercent}%`} · Остаток: {report.remainingPercent === null ? "неизвестен" : `${report.remainingPercent}%`}{report.stale && report.usedPercent !== null ? " · данные устарели" : ""}</p>
              <p>Сброс: {date(report.resetsAt)} · Обновлено: {date(report.observedAt)}</p>
              {report.trend?.ratePercentPerHour != null ? <p>Темп: {report.trend.ratePercentPerHour} п.п./ч · прогноз исчерпания: {date(report.trend.estimatedExhaustionAt)} · резерв: {date(report.trend.estimatedReserveAt)}</p> : null}
              {report.trend?.warning ? <p className="automationStop" role="status">{report.trend.warning}</p> : null}
              {report.source ? <small>Источник: {report.source}</small> : null}
            </div>;
          })}
          {!current.availability.usable && current.availability.reason ? <p className="automationStop" role="status">{current.availability.reason}</p> : null}
        </article>;
      })}</div>
      <label className="automationSwitch"><input type="checkbox" checked={edits.localFallbackEnabled ?? policy.localFallbackEnabled} onChange={event => change({ localFallbackEnabled: event.target.checked }, true)} /> Переходить на подходящие локальные модели и агенты</label>
      <label className="automationSwitch"><input type="checkbox" checked={edits.preferLocalInFreeSchedule ?? policy.preferLocalInFreeSchedule} onChange={event => change({ preferLocalInFreeSchedule: event.target.checked }, true)} /> Предпочитать локальные модели в свободных окнах расписания</label>
      <label className="automationSwitch"><input type="checkbox" checked={edits.cloudExecutorsEnabled ?? policy.cloudExecutorsEnabled} onChange={event => change({ cloudExecutorsEnabled: event.target.checked }, true)} /> Разрешать облачным исполнителям (OpenCode, API-модели каталога) брать работу, когда подписки закрыты</label>
    </fieldset>
    <p className="secretaryContext">Время локальной работы задаётся ниже в расписании режимом «Компьютер свободен». Режим владельца и занятые ресурсы имеют приоритет.</p>
    {!owner ? <p className="secretaryContext">Для изменения настроек нужен вход владельца.</p> : null}
    {saving ? <p role="status">Сохраняю…</p> : notice ? <p className="secretaryAnswer" role="status">{notice}</p> : null}
    {error ? <div className="errorBanner" role="alert">{error}{owner && Object.keys(pending.current).length ? <button className="secretaryButton" type="button" disabled={saving} onClick={() => void flush()}>Повторить сохранение</button> : null}</div> : null}
  </section>;
}
