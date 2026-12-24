import { humanError } from "./workshopResource";
import { usePanelPolling } from "./workshopActivity";
import { ArrowUpRight, Brain, Hexagon, LoaderCircle, Music, Play, Route, Sparkles, Square, Wand2 } from "lucide-react";
import { useEffect, useState } from "react";
import { ownerHeaders } from "./AgentOpsPanel";

// Tove (Шорёк) and Factory (Фабрика) run as independent background processes next to SnarkRoute.
// The card shows their own health state; closing the Мастерская does not stop them.
export type AutonomousState = "stopped" | "starting" | "ready" | "working" | "paused" | "paused_gpu" | "error" | "stopping" | "unavailable";
export type AutonomousStatus = { ok?: boolean; id: string; state: AutonomousState; running: boolean; url: string; mode?: string; current?: { title?: string } | null; error?: string };
type CardApp = { id: string; name: string; description: string; accent: string; icon: string; url: string };

const iconMap = { sparkles: Sparkles, route: Route, wand: Wand2, hexagon: Hexagon, brain: Brain, music: Music };

/** An application names either its own picture («/tove-icon.png») or one of the built-in signs («music»). */
export function AppIcon({ icon }: { icon: string }) {
  const Icon = iconMap[icon as keyof typeof iconMap] ?? Sparkles, picture = icon.startsWith("/");
  return <span className={`appIcon ${picture ? "branded" : ""}`}>{picture ? <img src={icon} alt="" /> : <Icon />}</span>;
}

export const AUTONOMOUS_LABELS: Record<AutonomousState, string> = {
  stopped: "остановлен", starting: "запускается", ready: "готов", working: "работает", paused: "пауза",
  paused_gpu: "пауза GPU", error: "ошибка", stopping: "останавливается", unavailable: "недоступен"
};

async function call(apiBase: string, path: string, init?: RequestInit): Promise<AutonomousStatus & { url: string }> {
  const response = await fetch(`${apiBase}${path}`, { ...init, headers: { ...await ownerHeaders(), ...Object.fromEntries(new Headers(init?.headers).entries()) } });
  const body = await response.json() as AutonomousStatus & { ok: boolean; error?: string };
  if (!response.ok || !body.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

export function AutonomousAppCard({ app, apiBase, index, openPath }: { app: CardApp; apiBase: string; index: number; openPath?: string }) {
  const [status, setStatus] = useState<AutonomousStatus>();
  const [action, setAction] = useState<"start" | "stop" | "open" | "">("");
  const [error, setError] = useState("");

  usePanelPolling(async signal => {
    try {
      const next = await call(apiBase, `/api/system/apps/${app.id}/status`, { signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
      if (!signal.aborted) { setStatus(next); setError(next.error ?? ""); }
    } catch (reason) {
      if (!signal.aborted) setError(humanError(reason, "Статус недоступен"));
      throw reason;
    }
  }, 15_000, true, undefined, app.id);

  async function change(next: "start" | "stop") {
    if (action) return; // one operation at a time; the server also refuses duplicate starts
    setAction(next); setError("");
    try {
      setStatus(await call(apiBase, `/api/system/apps/${app.id}/${next}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal: AbortSignal.timeout(70_000) }));
    } catch (reason) {
      setError(humanError(reason, "Не удалось изменить состояние"));
    } finally { setAction(""); }
  }

  async function open() {
    if (action) return;
    setAction("open"); setError("");
    if (openPath) { try { await call(apiBase, `/api/system/apps/${app.id}/open`, { method: "POST", signal: AbortSignal.timeout(70000) }); location.href = openPath; } catch (reason) { setError(humanError(reason)); } finally { setAction(""); } return; }
    const popup = window.open("about:blank", `snarkroute-${app.id}`);
    try {
      const result = await call(apiBase, `/api/system/apps/${app.id}/open`, { method: "POST", signal: AbortSignal.timeout(70_000) });
      if (popup) popup.location.href = result.url; else location.href = result.url;
    } catch (reason) {
      popup?.close(); setError(humanError(reason, "Не удалось открыть"));
    } finally { setAction(""); }
  }

  const state: AutonomousState = status?.state ?? "stopped";
  const busy = Boolean(action) || state === "starting" || state === "stopping";
  const live = ["ready", "working", "paused", "paused_gpu"].includes(state);
  const label = status ? AUTONOMOUS_LABELS[state] : "проверка…";
  const detail = error || (status?.current?.title ? `сейчас: ${status.current.title}` : status?.mode && status.mode !== "run" ? `режим: ${status.mode}` : "");
  return <div className={`appCard ${app.accent} autonomousCard`} style={{ animationDelay: `${index * 55}ms` }}>
    <button className="cardMain" onClick={() => void open()} disabled={busy || state === "unavailable"} title={error || `Открыть: ${app.name}`}>
      <span className="cardGlow" />
      <AppIcon icon={app.icon} />
      <span className="appCopy"><strong>{app.name}</strong><small>{app.description}</small></span>
      <span className="cardFooter">
        <span className={`status autonomous ${state}`}><span className="autonomousDot" />{label}</span>
        {action === "open" ? <LoaderCircle className="spin" /> : <ArrowUpRight />}
      </span>
      {detail ? <span className="autonomousDetail">{detail}</span> : null}
    </button>
    <span className="cardActions">
      {live || state === "stopping" || state === "error" && status?.running
        ? <button title={`Остановить: ${app.name}`} disabled={busy} onClick={() => void change("stop")}>{action === "stop" || state === "stopping" ? <LoaderCircle className="spin" /> : <Square />} Остановить</button>
        : <button title={`Запустить: ${app.name}`} disabled={busy || state === "unavailable"} onClick={() => void change("start")}>{action === "start" || state === "starting" ? <LoaderCircle className="spin" /> : <Play />} Запустить</button>}
    </span>
  </div>;
}
