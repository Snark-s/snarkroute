import { useState } from "react";
import type { AutoIntegrationView } from "../../server/src/agent-ops/auto-integration";
import { ownerHeaders } from "./ownerSession";
import { humanError } from "./workshopResource";

/** D-36: checked results reach main and the running server by themselves while this is on. */
export function AutoIntegrationSwitch({ apiBase, owner, view }: { apiBase: string; owner: boolean; view: AutoIntegrationView }) {
  const [changed, setChanged] = useState<AutoIntegrationView>(), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const shown = changed && changed.enabled !== view.enabled ? changed : view;
  async function toggle(enabled: boolean) {
    setBusy(true); setError("");
    try {
      const response = await fetch(`${apiBase}/api/agent-ops/auto-integration`, { method: "PUT", headers: { ...await ownerHeaders(), "Content-Type": "application/json" }, body: JSON.stringify({ enabled }), signal: AbortSignal.timeout(20_000) });
      const result = await response.json() as { autoIntegration: AutoIntegrationView; error?: string };
      if (!response.ok) throw new Error(result.error || "Выбор не сохранён.");
      setChanged(result.autoIntegration);
    } catch (reason) { setError(humanError(reason)); } finally { setBusy(false); }
  }
  return <details className="judgePanel">
    <summary>Автоперенос готового: {shown.enabled ? "включён" : "выключен"}</summary>
    <label style={{ display: "flex", alignItems: "center", gap: 8 }}><input type="checkbox" style={{ flex: "none", width: 16, height: 16, minHeight: 0, margin: 0 }} checked={shown.enabled} disabled={!owner || busy} onChange={event => void toggle(event.target.checked)} /><span>Переносить и перезапускать самой</span></label>
    <p>{shown.note}</p>
    <small>Проверенные задачи попадают в main, SnarkRoute перезапускается, когда никто не работает. Не запустится новая версия, вернётся прежняя. Деньги, правила Мастерской и пересёкшиеся правки остаются тебе.</small>
    {error ? <p className="opsQuotaError" role="alert">{error}</p> : null}
  </details>;
}
