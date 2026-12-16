import { useWorkshopActive } from "./workshopActivity";
import { Globe, LoaderCircle } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { ownerHeaders } from "./AgentOpsPanel";

type Status = {
  enabled: boolean;
  state: "disabled" | "starting" | "busy" | "idle" | "stopped";
  browser: { version: string; uptimeSec?: number; processes: number } | null;
  queue: { active: number; waiting: number; maxConcurrent: number; maxQueue: number };
  resources: { memoryMb?: number; cpuPercent?: number; maxMemoryMb: number };
  stats: { launches: number; crashes: number; recycles: number; jobs: number; failures: number; rejected: number; lastError?: string; lastCrashAt?: string };
  recent: Array<{ at: string; tool: string; host: string; ok: boolean; code?: string; ms: number }>;
};
type Login = { id: string; host: string; account: string };
type BrowserOwner = {
  actionsEnabled: boolean; stopped: boolean; policyReady: boolean; login: Login | null;
  sessions: Array<Login & { status: "active" | "expired"; signedInAt: string; usedAt?: string; permissions: Array<{ client: string; path: string; actions: string[] }> }>;
  journal: Array<{ at: string; client: string; task: string; host: string; action: string; field?: string; effect?: string; outcome?: string; status?: number; screenshot?: string }>;
};

const LABELS: Record<Status["state"], string> = { disabled: "Выключен", starting: "Запускается", busy: "Работает", idle: "Готов", stopped: "Спит · запустится по запросу" };
const CLASS: Record<Status["state"], string> = { disabled: "stopped", starting: "starting", busy: "running", idle: "running", stopped: "stopped" };

export function SnarkBrowserCard({ apiBase }: { apiBase: string }) {
  const [state, setState] = useState<Status>();
  const [error, setError] = useState("");
  const [owner, setOwner] = useState<BrowserOwner>();
  const [controls, setControls] = useState(false);
  const [ownerError, setOwnerError] = useState("");
  const [pending, setPending] = useState(false);
  const [url, setUrl] = useState("");
  const [account, setAccount] = useState("");
  const [site, setSite] = useState("");
  const [limit, setLimit] = useState(20);
  const [preview, setPreview] = useState("");
  const ownerBase = `${apiBase}/api/snarkbrowser/owner`;

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  async function ownerRequest(path = "", init?: RequestInit) {
    const response = await fetch(ownerBase + path, {
      ...init, headers: { ...await ownerHeaders(), ...(init?.body ? { "Content-Type": "application/json" } : {}) },
      signal: AbortSignal.timeout(45_000),
    });
    if (path.startsWith("/screenshots/") && response.ok) return response.blob();
    const data = await response.json();
    if (!data.ok || !response.ok) throw new Error(data.error?.message ?? "Операция недоступна.");
    return data;
  }

  async function refreshOwner() {
    try { setOwner(await ownerRequest()); }
    catch (reason) { setOwnerError(reason instanceof Error ? reason.message : "Управление недоступно."); }
  }

  async function change(path: string, body?: Record<string, unknown>, method = "POST") {
    setPending(true);
    setOwnerError("");
    try { await ownerRequest(path, { method, body: body ? JSON.stringify(body) : undefined }); }
    catch (reason) { setOwnerError(reason instanceof Error ? reason.message : "Операция не выполнена."); }
    finally { await refreshOwner(); setPending(false); }
  }

  async function showScreenshot(file: string) {
    try { setPreview(URL.createObjectURL(await ownerRequest("/screenshots/" + file))); }
    catch (reason) { setOwnerError(reason instanceof Error ? reason.message : "Снимок недоступен."); }
  }

  function startLogin(event: FormEvent) {
    event.preventDefault();
    void change("/login", { url, account });
  }

  const pollingActive = useWorkshopActive();
  useEffect(() => { if (!pollingActive) return;
    let disposed = false;
    const poll = async () => {
      try {
        const response = await fetch(`${apiBase}/api/snarkbrowser/status`, { signal: AbortSignal.timeout(8000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = await response.json() as Status;
        if (!disposed) { setState(body); setError(""); }
      } catch (reason) { if (!disposed) setError(reason instanceof Error ? reason.message : "Статус недоступен"); }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 15_000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [apiBase, pollingActive]);

  const latestDraft = owner?.journal.find(entry => entry.action === "draft_snapshot" && entry.screenshot);
  const status = state ? CLASS[state.state] : undefined;
  const summary = state
    ? `${state.browser ? `Chromium ${state.browser.version} · ${state.browser.processes} процесс.` : "Chromium не запущен"} · очередь ${state.queue.active}/${state.queue.maxConcurrent}${state.queue.waiting ? `, ждут ${state.queue.waiting}` : ""}`
    : "Общий браузер агентов";
  return <div className={`appCard cyan bridgeCard ${status ?? ""}`} style={{ animationDelay: "400ms" }}>
    <div className="cardMain bridgeMain">
      <span className="cardGlow" />
      <span className="bridgeHead">
        <span className="appIcon"><Globe /></span>
        <span className={`bridgeBadge ${status ?? "checking"}`}>{state?.state === "starting" ? <LoaderCircle className="spin" /> : null}{state ? LABELS[state.state] : "Проверка…"}</span>
      </span>
      <span className="appCopy"><strong>SnarkBrowser</strong><small>{summary}</small></span>
      <a className="bridgeBadge" href="/snarkbrowser">Открыть браузер ChatGPT</a>
      {state ? <ul className="bridgeChecks">
        <li className={state.resources.memoryMb !== undefined && state.resources.memoryMb > state.resources.maxMemoryMb ? "warning" : "ok"}><span className="bridgeDot" /><b>Память</b><span>{state.resources.memoryMb !== undefined ? `${state.resources.memoryMb} МБ из ${state.resources.maxMemoryMb}` : `предел ${state.resources.maxMemoryMb} МБ`}{state.resources.cpuPercent !== undefined ? ` · CPU ${state.resources.cpuPercent}%` : ""}</span></li>
        <li className={state.stats.crashes ? "warning" : "ok"}><span className="bridgeDot" /><b>Запросы</b><span>{state.stats.jobs} всего, ошибок {state.stats.failures}, отказов очереди {state.stats.rejected} · запусков {state.stats.launches}, сбоев {state.stats.crashes}</span></li>
        <li className="ok"><span className="bridgeDot" /><b>Политика</b><span>{owner?.actionsEnabled && !owner.stopped ? "действия по полномочиям задачи" : "публичное чтение"} · вход выполняет владелец</span></li>
        {state.recent.slice(0, 4).map(entry => <li key={entry.at + entry.host} className={entry.ok ? "ok" : "error"} title={entry.code}>
          <span className="bridgeDot" /><b>{new Date(entry.at).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}</b><span>{entry.host} · {entry.tool} · {(entry.ms / 1000).toFixed(1)} с{entry.code ? ` · ${entry.code}` : ""}</span>
        </li>)}
      </ul> : null}
      <button type="button" onClick={() => { setControls(!controls); if (!controls) void refreshOwner(); }}>
        {controls ? "Скрыть управление" : "Сеансы и действия"}
      </button>
      {controls && <div className="bridgeChecks" aria-label="Управление SnarkBrowser">
        {owner && <div>
          <button type="button" onClick={() => void change("/stop", { stopped: !owner.stopped })}>{owner.stopped ? "Разрешить действия" : "Остановить все действия"}</button>
          <button type="button" disabled={pending} onClick={() => void refreshOwner()}>Обновить</button>
          {!owner.actionsEnabled && <p>Действия агентов выключены настройкой SNARKBROWSER_ACTIONS.</p>}
          {!owner.policyReady && <p>Политика SnarkBridge недоступна. Использование сеансов агентами заблокировано.</p>}
        </div>}
        {owner?.login ? <div>
          <p>Окно открыто для {owner.login.account} · {owner.login.host}. Войдите и вернитесь на сайт, затем сохраните сеанс здесь.</p>
          <button type="button" disabled={pending} onClick={() => void change(`/login/${owner.login!.id}`, { save: true })}>Сохранить сеанс</button>
          <button type="button" disabled={pending} onClick={() => void change(`/login/${owner.login!.id}`, { save: false })}>Закрыть окно</button>
        </div> : owner && <form onSubmit={startLogin}>
          <label>Адрес сайта <input type="url" placeholder="https://" required value={url} onChange={event => setUrl(event.target.value)} /></label>
          <label>Название аккаунта <input required maxLength={120} value={account} onChange={event => setAccount(event.target.value)} /></label>
          <button type="submit" disabled={pending}>Открыть браузер и добавить вход</button>
        </form>}
        {owner?.sessions.map(session => <section key={session.id}>
          <strong>{session.account} · {session.host}</strong>
          <p>{session.status === "active" ? "Сохранён" : "Требуется повторный вход"} · вход {new Date(session.signedInAt).toLocaleString("ru-RU")}{session.usedAt && ` · последнее действие ${new Date(session.usedAt).toLocaleString("ru-RU")}`}</p>
          <button type="button" disabled={pending || Boolean(owner.login)} onClick={() => void change("/login", { id: session.id })}>Войти повторно</button>
          <button type="button" disabled={pending} onClick={() => {
            if (window.confirm(`Удалить сохранённый вход для «${session.account}»?`)) void change(`/sessions/${session.id}`, undefined, "DELETE");
          }}>Удалить сеанс</button>
          <details><summary>Разрешения агентов</summary>
            {session.permissions.length ? <ul>{session.permissions.map((rule, index) => <li key={index}>{rule.client} · {rule.path} · {rule.actions.join(", ")}</li>)}</ul> : <p>Нет разрешённых клиентов.</p>}
          </details>
        </section>)}
        {owner && <form onSubmit={event => { event.preventDefault(); void change("/limit", { host: site, max: limit }); }}>
          <label>Сайт <input value={site} required pattern="[a-z0-9.\-]+" placeholder="forms.yandex.ru" onChange={event => setSite(event.target.value)} /></label>
          <label>Отправок в сутки <input type="number" min={0} max={1000} required value={limit} onChange={event => setLimit(Number(event.target.value))} /></label>
          <button type="submit" disabled={pending}>Сохранить предел</button>
        </form>}
        {owner && <section aria-label="Просмотр черновика браузера">
          <strong>Последний черновик браузера</strong>
          {latestDraft?.screenshot ? <>
            <p>{latestDraft.host} · {new Date(latestDraft.at).toLocaleString("ru-RU")}</p>
            <button type="button" onClick={() => void showScreenshot(latestDraft.screenshot!)}>Показать заполненную страницу</button>
          </> : <p>Снимков черновиков пока нет.</p>}
          {preview && <><p>Снимок страницы, не живая вкладка.</p><img src={preview} alt="Снимок страницы SnarkBrowser" style={{ maxWidth: "100%" }} /><button type="button" onClick={() => setPreview("")}>Закрыть снимок</button></>}
        </section>}
        {owner && <details><summary>Журнал действий</summary>
          {owner.journal.length ? <ul>{owner.journal.map((entry, index) => <li key={index}>
            {new Date(entry.at).toLocaleString("ru-RU")} · {entry.client} · {entry.task} · {entry.host} · {entry.action}{entry.field && ` · ${entry.field}`}{entry.effect && ` · ${entry.effect}`}{entry.outcome && ` · ${entry.outcome}`}{entry.status && ` · HTTP ${entry.status}`}
            {entry.screenshot && <button type="button" onClick={() => void showScreenshot(entry.screenshot!)}>Снимок</button>}
          </li>)}</ul> : <p>Действий пока нет.</p>}
        </details>}
        {ownerError && <p role="alert">{ownerError}</p>}
      </div>}
      {error ? <p className="bridgeNotice">{error}</p> : state?.stats.lastError ? <p className="bridgeNotice">Последняя ошибка: {state.stats.lastError}</p> : null}
    </div>
  </div>;
}
