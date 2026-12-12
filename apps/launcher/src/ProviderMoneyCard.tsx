import { useWorkshopActive } from "./workshopActivity";
import { ArrowUpRight, LoaderCircle, RefreshCw, Wallet, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ownerHeaders } from "./AgentOpsPanel";

// D-17: what is left on each paid API account and the owner's weekly limit per provider.
// The server reads balances from the providers and enforces the limits; this panel only shows and edits them.
type Week = { limit: { amount: number; currency: "USD" | "RUB" } | null; limitUsd: number; spentUsd: number; reservedUsd: number; remainingUsd: number };
type Provider = { id: string; label: string; configured: boolean; state: "ok" | "not_configured" | "not_reported" | "error"; amount?: number; currency?: "USD" | "RUB" | "credits"; detail?: string; observedAt: string; week: Week };
type View = { weekStart: string; rubPerUsd: number; canEdit: boolean; providers: Provider[] };
type Draft = { amount: string; currency: "USD" | "RUB" };

const SIGN = { USD: "$", RUB: "₽", credits: "кр." } as const;
const BILLING_URLS: Record<string, string> = {
  openrouter: "https://openrouter.ai/settings/credits",
  polza: "https://polza.ai/dashboard/billing",
  kie: "https://kie.ai/billing",
  openai: "https://platform.openai.com/settings/organization/billing/overview",
  replicate: "https://replicate.com/account/billing",
  gemini: "https://aistudio.google.com/billing",
  minimax: "https://platform.minimax.io/user-center/payment/balance",
  rutronix: "https://rutronix.ai/dashboard/billing",
  jev: "https://console.typesafe.ai/billing"
};
export const money = (amount: number, currency: keyof typeof SIGN) => `${amount.toLocaleString("ru-RU", { maximumFractionDigits: 2 })} ${SIGN[currency]}`;
export function balanceText(provider: Pick<Provider, "state" | "amount" | "currency" | "detail">): string {
  if (provider.state === "ok" && provider.amount !== undefined && provider.currency) return money(provider.amount, provider.currency);
  if (provider.state === "not_configured") return "ключ не задан";
  if (provider.state === "not_reported") return "провайдер не сообщает";
  return "не прочитан";
}
export function weekText(week: Week): string {
  if (!week.limit) return "лимит не задан — платные вызовы агентов запрещены";
  const used = week.spentUsd + week.reservedUsd;
  return `за неделю ${used.toLocaleString("ru-RU", { maximumFractionDigits: 2 })} $ из ${money(week.limit.amount, week.limit.currency)}`;
}

function ProviderBillingLink({ provider }: { provider: Pick<Provider, "id" | "label"> }) {
  const url = BILLING_URLS[provider.id];
  return url ? <a className="providerBillingLink" href={url} target="_blank" rel="noopener noreferrer" title={`Оплата и пополнение ${provider.label} (новая вкладка)`}><strong>{provider.label}</strong><ArrowUpRight aria-hidden="true" /></a> : <strong>{provider.label}</strong>;
}

export function ProviderMoneyCard({ apiBase }: { apiBase: string }) {
  const [view, setView] = useState<View>(), [error, setError] = useState(""), [loading, setLoading] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({}), [saving, setSaving] = useState("");
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (open) dialog.current?.showModal(); }, [open]);

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${apiBase}/api/agent-ops${path}`, { ...init, headers: { ...await ownerHeaders(), ...(init?.body ? { "Content-Type": "application/json" } : {}) }, signal: AbortSignal.timeout(30_000) });
    const body = await response.json().catch(() => ({})) as { ok?: boolean; error?: string };
    if (!response.ok || body.ok === false) throw new Error(body.error || `HTTP ${response.status}`);
    return body as T;
  }
  async function load(refresh = false) {
    setLoading(true);
    try { setView(await request<View>(`/provider-money${refresh ? "?refresh=1" : ""}`)); setError(""); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Остатки недоступны"); }
    finally { setLoading(false); }
  }
  const pollingActive = useWorkshopActive();
  useEffect(() => { if (!pollingActive) return; void load(); const poll = window.setInterval(() => { if (!document.hidden) void load(); }, 5 * 60_000); return () => window.clearInterval(poll); }, [apiBase, pollingActive]);

  async function save(provider: Provider) {
    const draft = drafts[provider.id]; if (!draft) return;
    const amount = Number(draft.amount.replace(",", "."));
    if (!Number.isFinite(amount) || amount < 0) { setError(`${provider.label}: лимит — неотрицательное число.`); return; }
    setSaving(provider.id);
    try {
      await request(`/provider-money/${provider.id}/limit`, { method: "PUT", body: JSON.stringify({ amount, currency: draft.currency }) });
      setDrafts(current => { const { [provider.id]: _saved, ...rest } = current; return rest; });
      await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Лимит не сохранён"); }
    finally { setSaving(""); }
  }

  const connected = view?.providers.filter(provider => provider.configured) ?? [];
  const limited = connected.filter(provider => provider.week.limit !== null);
  const balances = connected.filter(provider => provider.state === "ok" || provider.state === "error").slice(0, 3);
  const spentUsd = connected.reduce((sum, provider) => sum + provider.week.spentUsd, 0);
  const reservedUsd = connected.reduce((sum, provider) => sum + provider.week.reservedUsd, 0);
  const limitUsd = limited.reduce((sum, provider) => sum + provider.week.limitUsd, 0);
  const remainingUsd = limited.reduce((sum, provider) => sum + provider.week.remainingUsd, 0);

  return <>
    <div className="appCard amber providerMoneyCard">
      <button type="button" className="cardMain" onClick={() => setOpen(true)} aria-haspopup="dialog">
        <span className="cardGlow" /><span className="appIcon"><Wallet /></span>
        <span className="appCopy"><strong>Деньги провайдеров</strong><small>{view ? `Лимиты заданы: ${limited.length} из ${connected.length} подключённых` : error || "Читаю остатки…"}</small></span>
      </button>
      {view ? <div className="providerMoneySummary">
        <dl className="providerMoneyBalances" aria-label="Остатки на счетах API">{balances.map(provider => <div key={provider.id}>
          <dt><ProviderBillingLink provider={provider} /></dt><dd className={provider.state === "error" || (provider.amount ?? 0) <= 0 ? "warning" : ""} title={provider.detail}>{balanceText(provider)}</dd>
        </div>)}</dl>
        {connected.length > balances.length ? <small>Ещё {connected.length - balances.length} — в подробностях</small> : null}
        <dl className="providerMoneyBudget" aria-label="Недельные лимиты в долларах">
          <div title="Расход / недельный лимит, в долларах"><dt>За неделю</dt><dd>{money(spentUsd, "USD")} / {money(limitUsd, "USD")}</dd></div>
          {reservedUsd > 0 ? <div><dt>В резерве</dt><dd>{money(reservedUsd, "USD")}</dd></div> : null}
          <div><dt>Доступно агентам</dt><dd>{money(remainingUsd, "USD")}</dd></div>
        </dl>
      </div> : null}
      <button type="button" className="cardFooter providerMoneyDetails" onClick={() => setOpen(true)} aria-haspopup="dialog"><span>Подробности и лимиты</span>{loading && !view ? <LoaderCircle className="spin" /> : <ArrowUpRight />}</button>
    </div>
    {open ? <dialog ref={dialog} className="providerMoneyDialog" aria-labelledby="provider-money-title" onClose={() => setOpen(false)} onClick={event => {
      if (event.target !== event.currentTarget) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) event.currentTarget.close();
    }}>
    <section className="providerMoney" aria-label="Деньги провайдеров API">
    <header>
      <h3 id="provider-money-title"><Wallet /> Деньги провайдеров</h3>
      <p>Остаток на счетах API и недельный лимит платных вызовов агентов. Платная модель включается только на верхних ступенях лестницы, когда подписки недоступны. Без лимита провайдер для агентов закрыт.</p>
      <div className="providerMoneyActions">
        <button type="button" title="Перечитать остатки у провайдеров" onClick={() => void load(true)} disabled={loading}>{loading ? <LoaderCircle className="spin" /> : <RefreshCw />}</button>
        <button type="button" title="Закрыть (Esc)" onClick={() => dialog.current?.close()}><X /></button>
      </div>
    </header>
    {error ? <p className="providerMoneyError" role="alert">{error}</p> : null}
    {!view ? <p role="status">{error ? "" : "Читаю остатки…"}</p> : <div className="providerMoneyTable"><table>
      <thead><tr><th>Провайдер</th><th>Остаток</th><th>Неделя (с {new Date(view.weekStart).toLocaleDateString("ru-RU", { timeZone: "Europe/Moscow", day: "numeric", month: "long" })})</th><th>Недельный лимит</th></tr></thead>
      <tbody>{view.providers.map(provider => {
        const draft = drafts[provider.id] ?? { amount: provider.week.limit ? String(provider.week.limit.amount) : "", currency: provider.week.limit?.currency ?? (provider.currency === "RUB" ? "RUB" : "USD") };
        const edit = (patch: Partial<Draft>) => setDrafts(current => ({ ...current, [provider.id]: { ...draft, ...patch } }));
        return <tr key={provider.id} className={provider.state === "ok" && (provider.amount ?? 0) <= 0 ? "empty" : provider.state}>
          <td><ProviderBillingLink provider={provider} /></td>
          <td title={provider.detail}>{balanceText(provider)}{provider.state === "error" && provider.detail ? <small>{provider.detail}</small> : null}</td>
          <td>{weekText(provider.week)}</td>
          <td>{view.canEdit && provider.configured ? <span className="providerLimit">
            <input inputMode="decimal" aria-label={`Недельный лимит ${provider.label}`} placeholder="0" value={draft.amount} onChange={event => edit({ amount: event.target.value })} onKeyDown={event => { if (event.key === "Enter") void save(provider); }} />
            <select aria-label={`Валюта лимита ${provider.label}`} value={draft.currency} onChange={event => edit({ currency: event.target.value as Draft["currency"] })}><option value="USD">$</option><option value="RUB">₽</option></select>
            <button type="button" disabled={!drafts[provider.id] || saving === provider.id} onClick={() => void save(provider)}>{saving === provider.id ? "…" : "Сохранить"}</button>
          </span> : provider.configured ? "задаёт владелец" : "—"}</td>
        </tr>;
      })}</tbody>
    </table></div>}
    </section>
    </dialog> : null}
  </>;
}
