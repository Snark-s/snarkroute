import { useWorkshopActive } from "./workshopActivity";
import { useCallback, useEffect, useState } from "react";
import { DatabaseBackup, LoaderCircle, Play } from "lucide-react";
import { ownerHeaders } from "./AgentOpsPanel";

/* Workshop button for SnarkDeploy: one click makes the same backup as SNARK_BACKUP.cmd
   (snapshot, verify, encrypted secrets, Beget) through /api/system/apps/snarkdeploy. */

type Step = { id: string; label: string; state: "pending" | "running" | "done" | "failed" | "skipped" };
type Run = {
  state: "running" | "done" | "failed" | "interrupted";
  startedAt?: string; finishedAt?: string | null; step?: string | null; steps?: Step[];
  bundle?: { name: string; bytes: number } | null; beget?: { ok: boolean; error?: string } | null; error?: string | null;
};
type Status = { running: boolean; recoveryFolder?: string; keyFound: boolean; latest?: { name: string; bytes: number; createdAt: string }; run?: Run };

const gb = (bytes: number) => (bytes / 1e9).toLocaleString("ru-RU", { maximumFractionDigits: 1 }) + " ГБ";
const when = (iso: string) => new Date(iso).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

export function describeBackup(status: Status | undefined, error: string): string {
  if (error) return error;
  if (!status) return "Проверка…";
  const run = status.run;
  if (status.running) {
    const step = run?.steps?.find(item => item.state === "running");
    return "Делается: " + (step?.label ?? "запуск") + "…";
  }
  if (run?.state === "failed") return "Не удалась: " + (run.error ?? "см. журнал snarkdeploy-backup");
  if (run?.state === "interrupted") return "Прервана" + (run.startedAt ? " (" + when(run.startedAt) + ")" : "") + ". Можно запустить снова.";
  if (!status.recoveryFolder) return "Диск копий SnarkBackups не подключён";
  if (!status.keyFound) return "Не подключён диск с паролем SnarkRecoveryKey";
  const latest = status.latest ? "Последняя: " + when(status.latest.createdAt) + " · " + gb(status.latest.bytes) : "Копий ещё нет";
  const cloud = run?.state === "done" && run.beget ? (run.beget.ok ? " · Beget ✓" : " · Beget не обновлён") : "";
  return latest + cloud;
}

export function BackupCard({ apiBase }: { apiBase: string }) {
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const response = await fetch(apiBase + "/api/system/apps/snarkdeploy/status");
    if (!response.ok) throw new Error("HTTP " + response.status);
    setStatus(await response.json() as Status);
  }, [apiBase]);

  const pollingActive = useWorkshopActive();
  useEffect(() => { if (!pollingActive) return;
    let active = true;
    const tick = () => { refresh().then(() => { if (active) setError(""); }, reason => { if (active) setError(String(reason)); }); };
    tick();
    const timer = window.setInterval(tick, status?.running ? 3000 : 60000);
    return () => { active = false; window.clearInterval(timer); };
  }, [refresh, status?.running, pollingActive]);

  async function start() {
    if (!window.confirm("Сделать резервную копию всей Мастерской? Это займёт от получаса: снимок, проверка, зашифрованные секреты и выгрузка на Beget. Работать можно дальше.")) return;
    setBusy(true); setError("");
    try {
      const response = await fetch(apiBase + "/api/system/apps/snarkdeploy/backup", { method: "POST", headers: await ownerHeaders() });
      const body = await response.json().catch(() => ({})) as Status & { error?: string };
      if (response.status === 401) throw new Error("Нужен вход владельца");
      if (!response.ok) throw new Error(body.error ?? "HTTP " + response.status);
      setStatus(body);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }

  const running = Boolean(status?.running);
  const ready = Boolean(status?.recoveryFolder && status.keyFound);
  return <div className="appCard violet">
    <button type="button" className="cardMain" onClick={() => void start()} disabled={busy || running || !ready} aria-label="Сделать резервную копию Мастерской" title={status?.recoveryFolder ? "Диск копий: " + status.recoveryFolder : undefined}>
      <span className="cardGlow" />
      <span className="appIcon"><DatabaseBackup /></span>
      <span className="appCopy"><strong>Резервная копия</strong><small>SnarkDeploy · вся Мастерская для переезда на новый компьютер</small></span>
      <span className="cardFooter"><span className="status">{describeBackup(status, error)}</span>{busy || running ? <LoaderCircle className="spin" /> : <Play />}</span>
    </button>
  </div>;
}
