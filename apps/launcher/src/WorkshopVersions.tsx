import { useWorkshopActive } from "./workshopActivity";
import { useEffect, useState } from "react";

const frontend = import.meta.env.VITE_WORKSHOP_FRONTEND_BUILD ?? (import.meta.env.DEV ? "dev" : "manual");
const expectedApi = 1;
export const expectedBrowserApi = 2;
type Backend = { apiVersion?: number; backendVersion?: string; snarkBrowserLiveVersion?: number; startedAt?: string; launchSource?: { revision: string; sourceHash: string; dirty: boolean } };

export function WorkshopVersions({ apiBase, browser = false }: { apiBase: string; browser?: boolean }) {
  const active = useWorkshopActive();
  const [backend, setBackend] = useState<Backend>();
  const [published, setPublished] = useState<string>();
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    const read = (url: string) => fetch(url, { cache: "no-store", signal: AbortSignal.timeout(4000) })
      .then(response => response.ok ? response.json() : Promise.reject());
    const check = async () => {
      const [api, ui] = await Promise.allSettled([read(apiBase + "/api/health"), read("/workshop-version.json")]);
      if (stopped) return;
      setOffline(api.status === "rejected");
      if (api.status === "fulfilled") setBackend(api.value);
      if (ui.status === "fulfilled" && typeof ui.value.build === "string") setPublished(ui.value.build);
    };
    void check();
    const timer = window.setInterval(check, 15_000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [apiBase, active]);
  const incompatible = backend && (backend.apiVersion !== expectedApi || browser && backend.snarkBrowserLiveVersion !== expectedBrowserApi);
  const backendApi = backend ? `${backend.backendVersion ?? "без версии"} / API ${backend.apiVersion}` : "…";
  const browserApi = browser && backend?.snarkBrowserLiveVersion ? ` · API браузера ${backend.snarkBrowserLiveVersion}` : "";
  return <div className="workshopVersions">
    <span>Интерфейс {frontend.slice(0, 12)} · Сервер {offline ? "недоступен" : backendApi + browserApi}</span>
    {backend ? <details><summary>О запущенной сборке</summary>
      {backend.startedAt ? <span>Сервер запущен {new Date(backend.startedAt).toLocaleString("ru-RU")}</span> : null}
      {backend.launchSource ? <p>Ревизия {backend.launchSource.revision.slice(0, 12)} · отпечаток исходников при запуске {backend.launchSource.sourceHash.slice(0, 12)}{backend.launchSource.dirty ? " · были локальные правки" : ""}</p> : <p>Сведения об исходниках запуска недоступны.</p>}
    </details> : null}
    {incompatible && !offline && <span role="alert">Версии интерфейса и сервера несовместимы. Для новых функций SnarkBrowser требуется обновить сервер.</span>}
    {published && published !== frontend && <button type="button" onClick={() => location.reload()}>Загрузить новый интерфейс</button>}
  </div>;
}
