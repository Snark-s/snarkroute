import { useWorkshopActive } from "./workshopActivity";
import { useEffect, useState } from "react";
import { AlertTriangle, ArrowUpRight, CheckCircle2, Circle, Clock, LoaderCircle } from "lucide-react";

/** Real work state of Tech Radar from /api/tech-radar/health, not "the page process is up". */
export type TechRadarHealth = {
  state: "working" | "waiting" | "idle" | "attention" | "stopped";
  active: { project: string; status: string; since: string } | null; queued: number;
  waiting: { project: string; reason: string; until: string; count: number } | null;
  completed24h: number; failed24h: number; lastFailure: { project: string; error: string; at: string } | null; lastCompletedAt: string | null; unseenChanges: number;
  telegram?: Array<{ id: string; handle: string; kind: "channel" | "comments"; title: string | null; enabled: boolean; lastCheckedAt: string | null; lastOkAt: string | null; lastError: string | null; stats: { messages: number; links: number; github: number; other: number } }>;
  rabbit?: { pending: number; lastAt?: string; ok?: boolean; error?: string; opportunities?: number; tools?: number };
};

export function techRadarStatus(health: TechRadarHealth | undefined, error: string): { text: string; tone: "on" | "wait" | "bad" | "off"; title: string } {
  if (!health) return { text: error ? "нет связи" : "проверяю…", tone: error ? "bad" : "off", title: error || "Запрашиваю состояние Технорадара" };
  const time = (value: string) => new Date(value).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const sources = (health.telegram ?? []).map(source => `Telegram ${source.kind === "comments" ? "чат" : "канал"} ${source.title ?? source.handle}: ${!source.enabled ? "выключен" : source.lastError ? `ошибка — ${source.lastError}` : source.lastCheckedAt ? `проверен ${time(source.lastCheckedAt)}, ссылок на GitHub ${source.stats.github}` : "ещё не проверялся"}`);
  const tail = [`за сутки: готово ${health.completed24h}, ошибок ${health.failed24h}`, health.lastCompletedAt ? `последнее исследование ${time(health.lastCompletedAt)}` : "исследований ещё не было", ...sources];
  const rabbit = health.rabbit;
  if (rabbit && (rabbit.lastAt || rabbit.pending)) tail.push(`Белый Кролик: ${rabbit.pending ? `ждут разбора ${rabbit.pending}; ` : ""}${!rabbit.lastAt ? "ещё не разбирал" : rabbit.ok ? `разобрал ${time(rabbit.lastAt)}: опенколлов ${rabbit.opportunities ?? 0}, инструментов ${rabbit.tools ?? 0}` : `ошибка ${time(rabbit.lastAt)} — ${rabbit.error}`}`);
  const brokenSource = (health.telegram ?? []).find(source => source.enabled && source.lastError);
  if (health.state === "stopped") return { text: "остановлен", tone: "bad", title: "Служба Технорадара остановлена." };
  if (health.state === "working") return { text: health.active ? `исследует: ${health.active.project}` : `в очереди ${health.queued}`, tone: "on", title: [`В очереди: ${health.queued}`, ...tail].join("\n") };
  if (health.state === "waiting" && health.waiting) return { text: `ждёт до ${time(health.waiting.until)}`, tone: "wait", title: [`${health.waiting.count} в ожидании: ${health.waiting.reason}`, ...tail].join("\n") };
  if (health.state === "attention" && health.lastFailure) return { text: `ошибка: ${health.lastFailure.project}`, tone: "bad", title: [`${health.lastFailure.error}`, ...tail].join("\n") };
  if (brokenSource) return { text: `Telegram: ошибка (${brokenSource.handle})`, tone: "bad", title: tail.join("\n") };
  const listening = (health.telegram ?? []).filter(source => source.enabled).length;
  return { text: health.unseenChanges ? `новое: ${health.unseenChanges}` : listening ? `слушает Telegram: ${listening}` : "ждёт ссылок", tone: "off", title: tail.join("\n") };
}

export function TechRadarCard({ apiBase, running, busy, index, onOpen }: {
  apiBase: string;
  running: boolean;
  busy: boolean;
  index: number;
  onOpen: () => void;
}) {
  const [health, setHealth] = useState<TechRadarHealth>();
  const [error, setError] = useState("");
  const pollingActive = useWorkshopActive();
  useEffect(() => { if (!pollingActive) return;
    let alive = true;
    const load = () => fetch(`${apiBase}/api/tech-radar/health`, { signal: AbortSignal.timeout(10_000) })
      .then(async response => { const body = await response.json(); if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`); return body as TechRadarHealth; })
      .then(value => { if (alive) { setHealth(value); setError(""); } }, reason => { if (alive) setError(reason instanceof Error ? reason.message : String(reason)); });
    void load();
    const timer = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(timer); };
  }, [apiBase, pollingActive]);
  const status = techRadarStatus(health, error);
  const Icon = status.tone === "on" ? (health?.active ? LoaderCircle : CheckCircle2) : status.tone === "wait" ? Clock : status.tone === "bad" ? AlertTriangle : Circle;
  return <div className="appCard cyan" style={{ animationDelay: `${index * 55}ms` }}>
    <button className="cardMain" onClick={onOpen} disabled={busy} title={`Открыть Технорадар\n${status.title}${running ? "" : "\nСтраница Технорадара (Living Canvas) сейчас не запущена; откроется по нажатию."}`}>
      <span className="cardGlow" />
      <span className="appIcon branded"><img src="/tech-radar-icon.svg" alt="" /></span>
      <span className="appCopy"><strong>Технорадар</strong><small>Проекты, исследования и решения для SnarkRoute</small></span>
      <span className="cardFooter">
        <span className={status.tone === "on" ? "status on" : "status"}><Icon className={health?.active ? "spin" : undefined} />{busy ? "запускается" : status.text}</span>
        {busy ? <LoaderCircle className="spin" /> : <ArrowUpRight />}
      </span>
    </button>
  </div>;
}
