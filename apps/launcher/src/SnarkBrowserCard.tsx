import { Globe, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";

// SnarkBrowser (shared headless Chromium for reading public pages). Read-only tile: state, queue, resources,
// crashes and the last requests (hosts only) from GET /api/snarkbrowser/status.
type Status = {
  enabled: boolean;
  state: "disabled" | "starting" | "busy" | "idle" | "stopped";
  browser: { version: string; uptimeSec?: number; processes: number } | null;
  queue: { active: number; waiting: number; maxConcurrent: number; maxQueue: number };
  resources: { memoryMb?: number; cpuPercent?: number; maxMemoryMb: number };
  stats: { launches: number; crashes: number; recycles: number; jobs: number; failures: number; rejected: number; lastError?: string; lastCrashAt?: string };
  recent: Array<{ at: string; tool: string; host: string; ok: boolean; code?: string; ms: number }>;
};

const LABELS: Record<Status["state"], string> = { disabled: "Выключен", starting: "Запускается", busy: "Читает страницы", idle: "Готов", stopped: "Спит · запустится по запросу" };
const CLASS: Record<Status["state"], string> = { disabled: "stopped", starting: "starting", busy: "running", idle: "running", stopped: "stopped" };

export function SnarkBrowserCard({ apiBase }: { apiBase: string }) {
  const [state, setState] = useState<Status>();
  const [error, setError] = useState("");

  useEffect(() => {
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
    const timer = window.setInterval(() => void poll(), 5000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [apiBase]);

  const status = state ? CLASS[state.state] : undefined;
  const summary = state
    ? `${state.browser ? `Chromium ${state.browser.version} · ${state.browser.processes} процесс.` : "Chromium не запущен"} · очередь ${state.queue.active}/${state.queue.maxConcurrent}${state.queue.waiting ? `, ждут ${state.queue.waiting}` : ""}`
    : "Общий браузер агентов для публичных сайтов";
  return <div className={`appCard cyan bridgeCard ${status ?? ""}`} style={{ animationDelay: "400ms" }}>
    <div className="cardMain bridgeMain">
      <span className="cardGlow" />
      <span className="bridgeHead">
        <span className="appIcon"><Globe /></span>
        <span className={`bridgeBadge ${status ?? "checking"}`}>{state?.state === "starting" ? <LoaderCircle className="spin" /> : null}{state ? LABELS[state.state] : "Проверка…"}</span>
      </span>
      <span className="appCopy"><strong>SnarkBrowser</strong><small>{summary}</small></span>
      {state ? <ul className="bridgeChecks">
        <li className={state.resources.memoryMb !== undefined && state.resources.memoryMb > state.resources.maxMemoryMb ? "warning" : "ok"}><span className="bridgeDot" /><b>Память</b><span>{state.resources.memoryMb !== undefined ? `${state.resources.memoryMb} МБ из ${state.resources.maxMemoryMb}` : `предел ${state.resources.maxMemoryMb} МБ`}{state.resources.cpuPercent !== undefined ? ` · CPU ${state.resources.cpuPercent}%` : ""}</span></li>
        <li className={state.stats.crashes ? "warning" : "ok"}><span className="bridgeDot" /><b>Запросы</b><span>{state.stats.jobs} всего, ошибок {state.stats.failures}, отказов очереди {state.stats.rejected} · запусков {state.stats.launches}, сбоев {state.stats.crashes}</span></li>
        <li className="ok"><span className="bridgeDot" /><b>Политика</b><span>только чтение · без форм, входа, загрузок и капч · локальная сеть закрыта</span></li>
        {state.recent.slice(0, 4).map(entry => <li key={entry.at + entry.host} className={entry.ok ? "ok" : "error"} title={entry.code}>
          <span className="bridgeDot" /><b>{new Date(entry.at).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}</b><span>{entry.host} · {entry.tool} · {(entry.ms / 1000).toFixed(1)} с{entry.code ? ` · ${entry.code}` : ""}</span>
        </li>)}
      </ul> : null}
      {error ? <p className="bridgeNotice">{error}</p> : state?.stats.lastError ? <p className="bridgeNotice">Последняя ошибка: {state.stats.lastError}</p> : null}
    </div>
  </div>;
}
