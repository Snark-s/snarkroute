import { useWorkshopActive, useWorkshopResource } from "./workshopActivity";
import { readWorkshopJson } from "./workshopResource";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import { useEffect, useState } from "react";

const frontend = import.meta.env.VITE_WORKSHOP_FRONTEND_BUILD ?? (import.meta.env.DEV ? "dev" : "manual");
const expectedApi = 1;
export const expectedBrowserApi = 2;
type Backend = { apiVersion?: number; backendVersion?: string; snarkBrowserLiveVersion?: number; startedAt?: string; launchSource?: { revision: string; sourceHash: string; dirty: boolean } };

type SentinelRun = {
  checkedAt: string;
  tiles: Array<{ tileId: string; label: string; status: string; restarted: boolean }>;
  tickets: Array<{ tileId: string; label: string; detail: string; createdAt: string }>;
  diagnostics?: {
    disk: { state: "ok" | "warning" | "unknown"; freeBytes?: number };
    backup: { state: "ok" | "warning" | "unknown"; verifiedAt?: string };
  };
};
const tileState: Record<string, string> = { ok: "На связи", off: "Остановлено", degraded: "С перебоями", stuck: "Требует проверки" };

function WorkshopSentinel({ apiBase }: { apiBase: string }) {
  const [open, setOpen] = useState(false);
  const url = apiBase + "/api/sentinel";
  const view = useWorkshopResource(url, signal => readWorkshopJson<{ enabled: boolean; latest: SentinelRun | null }>(url, { signal }),
    { enabled: open, interval: 60_000 });
  const result = view.value?.latest;
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Смотритель</summary>
    {open ? <>
      <WorkshopDataNotice data={view} />
      {view.value?.enabled === false ? <p>Проверки выключены.</p> : null}
      {view.value?.enabled === true && result == null ? <p>Ожидается первая проверка.</p> : null}
      {result ? <>
        <p>Последняя проверка {new Date(result.checkedAt).toLocaleString("ru-RU")}</p>
        {result.diagnostics ? <ul>
          <li>{result.diagnostics.disk.freeBytes === undefined
            ? "Свободное место неизвестно"
            : `Свободно ${(result.diagnostics.disk.freeBytes / 1024 ** 3).toLocaleString("ru-RU", { maximumFractionDigits: 1 })} ГиБ на диске SnarkRoute${result.diagnostics.disk.state === "warning" ? " · меньше 5 ГиБ" : ""}`}</li>
          <li>{result.diagnostics.backup.verifiedAt === undefined
            ? "В журнале SnarkDeploy нет подтверждённой проверки архива"
            : `Архив проверен ${new Date(result.diagnostics.backup.verifiedAt).toLocaleString("ru-RU")}${result.diagnostics.backup.state === "warning" ? " · прошло 7 дней или больше" : ""}`}</li>
        </ul> : null}
        <ul>{result.tiles.map(tile => <li key={tile.tileId}>{tile.label} · {tileState[tile.status] ?? "Состояние неизвестно"}{tile.restarted ? " · перезапущено Смотрителем" : ""}</li>)}</ul>
        {result.tickets.map(ticket => <details key={ticket.tileId + ticket.createdAt}><summary>{ticket.label}</summary><p>{ticket.detail}</p></details>)}
      </> : null}
    </> : null}
  </details>;
}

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
    {!browser ? <WorkshopSentinel apiBase={apiBase} /> : null}
    {incompatible && !offline && <span role="alert">Версии интерфейса и сервера несовместимы. Для новых функций SnarkBrowser требуется обновить сервер.</span>}
    {published && published !== frontend && <button type="button" onClick={() => location.reload()}>Загрузить новый интерфейс</button>}
  </div>;
}
