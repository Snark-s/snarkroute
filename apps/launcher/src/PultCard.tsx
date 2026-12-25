import { useState } from "react";
import { LoaderCircle, Smartphone } from "lucide-react";
import { humanError } from "./workshopResource";
import { usePanelPolling } from "./workshopActivity";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import qrcode from "./vendor/qrcode-generator.mjs";

/** One path for all dark cells: crisp at any size and no picture leaves the page. */
export function qrPath(text: string): { size: number; path: string } {
  const code = qrcode(0, "M"); code.addData(text); code.make();
  const size = code.getModuleCount(); let path = "";
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (code.isDark(y, x)) path += `M${x} ${y}h1v1h-1z`;
  return { size, path };
}

/** D-37: connects the owner's phone to the Workshop. The link is a key, so it is shown only on his press. */
export function PultCard({ apiBase }: { apiBase: string }) {
  const { hasToken } = useOwnerSession();
  const [enabled, setEnabled] = useState<boolean>();
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  usePanelPolling(async signal => {
    if (!hasToken) return;
    try { const { pult } = await workshopRequest<{ pult: { enabled: boolean } }>(apiBase, "/api/workshop/pult", { signal }, true); if (!signal.aborted) setEnabled(pult.enabled); }
    catch (reason) { if (!signal.aborted) setError(humanError(reason)); throw reason; }
  }, 60_000);
  async function run(action: "link" | "enable" | "rotate" | "disable") {
    setBusy(true); setError(""); setCopied(false);
    try {
      const result = await workshopRequest<{ link?: string }>(apiBase, "/api/workshop/pult", { method: "POST", body: JSON.stringify({ action }) }, true, 60_000);
      setLink(result.link ?? ""); setEnabled(action !== "disable");
    } catch (reason) { setError(humanError(reason)); } finally { setBusy(false); }
  }
  const state = !hasToken ? "Нужен вход владельца" : error && enabled === undefined ? "Состояние не прочитано" : enabled === undefined ? "Проверка…" : enabled ? "Включён" : "Выключен";
  const code = link ? qrPath(link) : undefined;
  return <div className="appCard violet">
    <button type="button" className="cardMain" disabled={busy || !hasToken || enabled === undefined} aria-expanded={Boolean(link)} onClick={() => link ? setLink("") : void run(enabled ? "link" : "enable")}>
      <span className="cardGlow" /><span className="appIcon"><Smartphone /></span>
      <span className="appCopy"><strong>Пульт через интернет</strong><small>Перезапуск, задачи, лимиты и Секретарь с телефона</small></span>
      <span className="cardFooter"><span className="status">{state}</span>{busy ? <LoaderCircle className="spin" /> : <span>{link ? "Скрыть код" : enabled ? "Показать код" : "Включить"}</span>}</span>
    </button>
    {error ? <p className="errorBanner" role="alert">{error}</p> : null}
    {code ? <div style={{ padding: 16 }}>
      <svg role="img" aria-label="Код ссылки пульта" viewBox={`-4 -4 ${code.size + 8} ${code.size + 8}`} shapeRendering="crispEdges" style={{ display: "block", width: "100%", maxWidth: 260, margin: "0 auto", background: "#fff" }}><path d={code.path} fill="#000" /></svg>
      <p>Наведи камеру телефона. Ссылка даёт управление Мастерской, поэтому никому её не пересылай.</p>
      <div className="opsActions">
        <button type="button" className="secretaryButton" onClick={() => void navigator.clipboard.writeText(link).then(() => setCopied(true), () => setError("Браузер не дал скопировать ссылку."))}>{copied ? "Скопировано" : "Скопировать ссылку"}</button>
        <button type="button" className="secretaryButton" disabled={busy} onClick={() => { if (window.confirm("Выпустить новую ссылку? Все подключённые телефоны отключатся.")) void run("rotate"); }}>Новая ссылка</button>
        <button type="button" className="secretaryButton" disabled={busy} onClick={() => { if (window.confirm("Выключить пульт? Подключённые телефоны потеряют доступ.")) void run("disable"); }}>Выключить</button>
      </div>
    </div> : null}
  </div>;
}
