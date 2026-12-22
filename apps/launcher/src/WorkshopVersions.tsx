import { Folded, usePanelPolling, useWorkshopResource } from "./workshopActivity";
import { readWorkshopJson } from "./workshopResource";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import { useState } from "react";
import { WorkshopComponents } from "./WorkshopComponents";
import { WorkshopApplyPanel } from "./WorkshopApply";

const frontend = import.meta.env.VITE_WORKSHOP_FRONTEND_BUILD ?? (import.meta.env.DEV ? "dev" : "manual");
const expectedApi = 1;
export const expectedBrowserApi = 2;
type Backend = { apiVersion?: number; backendVersion?: string; snarkBrowserLiveVersion?: number; startedAt?: string; launchSource?: { revision: string; sourceHash: string; dirty: boolean } };

type Health = "unknown" | "ok" | "warning";
type SentinelRun = {
  checkedAt: string;
  status: string;
  tiles: Array<{ tileId: string; label: string; status: string; restarted: boolean; hung?: boolean; restartsExhausted?: boolean }>;
  tickets: Array<{ tileId: string; label: string; detail: string; createdAt: string }>;
  diagnostics?: {
    server?: { state: Health; dirty?: boolean; revision?: string; branch?: string };
    responsiveness?: { state: Health; longestMs?: number };
    registries?: { state: Health; problems?: string[] };
    frontend?: { state: Health };
    packages?: { state: Health; stale?: string[]; checked?: number };
    queue?: { state: Health; running?: number; stalled?: number; uncertain?: number; incomplete?: boolean };
    locks?: { state: Health; suspect?: number; total?: number };
    schedules?: { state: Health; failed?: number; total?: number };
    disk: { state: "ok" | "warning" | "unknown"; freeBytes?: number };
    backup: { state: "ok" | "warning" | "unknown"; verifiedAt?: string };
  };
};
type SentinelAction = { at: string; label: string; ok: boolean; reason: string };
type KnownGood = { revision: string; verifiedAt: string };
const tileState: Record<string, string> = { ok: "На связи", off: "Остановлено", degraded: "С перебоями", stuck: "Требует проверки" };

function WorkshopSentinel({ apiBase }: { apiBase: string }) {
  const [open, setOpen] = useState(false);
  const url = apiBase + "/api/sentinel";
  const view = useWorkshopResource(url, signal => readWorkshopJson<{ enabled: boolean; latest: SentinelRun | null; actions?: SentinelAction[]; knownGood?: { current: KnownGood | null; reason?: string; versions: KnownGood[] } }>(url, { signal }),
    { enabled: open, interval: 60_000 });
  const result = view.state === "ready" ? view.value?.latest : undefined;
  const info = result?.diagnostics;
  const proven = view.state === "ready" ? view.value?.knownGood : undefined;
  const age = result && Date.now() - Date.parse(result.checkedAt);
  const fresh = view.value?.enabled && typeof age === "number" && age >= -60_000 && age < 11 * 60_000;
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Смотритель</summary>
    {open ? <>
      <WorkshopDataNotice data={view} />
      {view.value?.enabled === false ? <p>Проверки выключены.</p> : null}
      {view.state === "ready" && view.value?.enabled === true && result == null ? <p>Ожидается первая проверка.</p> : null}
      {result ? <>
        <p>Последняя проверка {new Date(result.checkedAt).toLocaleString("ru-RU")}</p>
        <p>{fresh ? tileState[result.status] ?? "Состояние неизвестно" : "Нет свежей проверки"}</p>
        {proven ? <p>{proven.versions[0]
          ? `Последняя проверенная рабочая версия: ${proven.versions[0].revision.slice(0, 12)} от ${new Date(proven.versions[0].verifiedAt).toLocaleString("ru-RU")}.${proven.current ? " Она сейчас запущена." : ""}`
          : "Проверенной рабочей версии пока нет."}{proven.reason ? ` Запущенная версия ещё не проверена: ${proven.reason[0]!.toLowerCase()}${proven.reason.slice(1)}.` : ""}</p> : null}
        {fresh && info ? <ul>
          {info.server ? <li>{info.server.state === "warning" ? "Исходники сервера изменились после запуска. Требуется перезапуск."
            : info.server.state === "ok" ? "Исходники совпадают с запуском сервера." : "Сверить исходники сервера не удалось."}
            {info.server.revision ? " Git " + info.server.revision : ""}{info.server.branch && info.server.branch !== "main" ? ` · открыта ветка ${info.server.branch}, а не main` : ""}{info.server.dirty ? " · есть локальные правки" : ""}</li> : null}
          {info.responsiveness?.state === "warning" ? <li>Сервер не отвечал {Math.round((info.responsiveness.longestMs ?? 0) / 1000)} с подряд с прошлой проверки.</li> : null}
          {info.registries ? <li>{info.registries.state === "ok" ? "Списки приложений согласованы." : info.registries.state === "unknown" ? "Сверить списки приложений не удалось." : `Списки приложений расходятся: ${(info.registries.problems ?? []).join("; ")}`}</li> : null}
          {info.frontend ? <li>{info.frontend.state === "warning" ? "Интерфейс требует пересборки."
            : info.frontend.state === "ok" ? "Сборка интерфейса соответствует исходникам." : "Сведения о сборке интерфейса неполны."}</li> : null}
          {info.packages ? <li>{info.packages.state === "warning"
            ? `Пакеты собраны раньше последней правки исходников: ${(info.packages.stale ?? []).join(", ")}. Требуются сборка и перезапуск сервера.`
            : info.packages.state === "ok" ? `Сборки пакетов сервера не старше исходников · проверено ${info.packages.checked ?? 0}`
              : "Сверить сборки пакетов сервера не удалось."}</li> : null}
          {info.queue ? <li>{info.queue.state === "unknown" ? "Очередь недоступна" :
            `В работе ${info.queue.running} · без прогресса 30 минут или дольше ${info.queue.stalled} · исход неизвестен ${info.queue.uncertain}`}
            {info.queue.incomplete ? " · часть поручений не прочитана" : ""}</li> : null}
          {info.locks ? <li>{info.locks.state === "unknown" ? "Блокировки недоступны" :
            `Блокировок ${info.locks.total} · требуют проверки ${info.locks.suspect}`}</li> : null}
          {info.schedules ? <li>{info.schedules.state === "unknown" ? "Расписания недоступны" :
            `Расписаний ${info.schedules.total} · последний запуск с ошибкой у ${info.schedules.failed}`}</li> : null}
        </ul> : null}
        {fresh && result.diagnostics ? <ul>
          <li>{result.diagnostics.disk.freeBytes === undefined
            ? "Свободное место неизвестно"
            : `Свободно ${(result.diagnostics.disk.freeBytes / 1024 ** 3).toLocaleString("ru-RU", { maximumFractionDigits: 1 })} ГиБ на диске SnarkRoute${result.diagnostics.disk.state === "warning" ? " · меньше 5 ГиБ" : ""}`}</li>
          <li>{result.diagnostics.backup.verifiedAt === undefined
            ? "В журнале SnarkDeploy нет подтверждённой проверки архива"
            : `Архив проверен ${new Date(result.diagnostics.backup.verifiedAt).toLocaleString("ru-RU")}${result.diagnostics.backup.state === "warning" ? " · прошло 7 дней или больше" : ""}`}</li>
        </ul> : null}
        {fresh ? <ul>{result.tiles.map(tile => <li key={tile.tileId}>{tile.label} · {tile.hung ? "Завис: программа запущена, но не отвечает" : tileState[tile.status] ?? "Состояние неизвестно"}{tile.restarted ? " · перезапущено Смотрителем" : ""}{tile.restartsExhausted ? " · запуск не помогает, больше не пробую" : ""}</li>)}</ul> : null}
        {view.value?.actions?.length ? <details><summary>Что Смотритель сделал сам · {view.value.actions.length}</summary>
          <ul>{view.value.actions.map(action => <li key={action.at + action.label}>{new Date(action.at).toLocaleString("ru-RU")} · {action.label} · {action.ok ? "восстановлено" : "не помогло"}: {action.reason}</li>)}</ul></details> : null}
        {result.tickets.map(ticket => <details key={ticket.tileId + ticket.createdAt}><summary>{ticket.label}</summary><p>{ticket.detail}</p></details>)}
      </> : null}
    </> : null}
  </details>;
}

export function WorkshopVersions({ apiBase, browser = false }: { apiBase: string; browser?: boolean }) {
  const [backend, setBackend] = useState<Backend>();
  const [published, setPublished] = useState<string>();
  const [offline, setOffline] = useState(false);
  usePanelPolling(async signal => {
    const read = (url: string) => fetch(url, { cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) })
      .then(response => response.ok ? response.json() : Promise.reject());
    const [api, ui] = await Promise.allSettled([read(apiBase + "/api/health"), read("/workshop-version.json")]);
    if (signal.aborted) return;
    setOffline(api.status === "rejected");
    setBackend(api.status === "fulfilled" ? api.value : undefined);
    setPublished(ui.status === "fulfilled" && typeof ui.value?.build === "string" ? ui.value.build : undefined);
  }, 60_000);
  const incompatible = backend && (backend.apiVersion !== expectedApi || browser && backend.snarkBrowserLiveVersion !== expectedBrowserApi);
  const backendApi = backend ? `${backend.backendVersion || backend.launchSource?.revision?.slice(0, 12) || "версия неизвестна"} / API ${backend.apiVersion}` : "…";
  const browserApi = browser && backend?.snarkBrowserLiveVersion ? ` · API браузера ${backend.snarkBrowserLiveVersion}` : "";
  return <div className="workshopVersions">
    <span>Интерфейс {frontend.slice(0, 12)} · Сервер {offline ? "недоступен" : backendApi + browserApi}</span>
    {backend ? <details><summary>О запущенной сборке</summary>
      {backend.startedAt ? <span>Сервер запущен {new Date(backend.startedAt).toLocaleString("ru-RU")}</span> : null}
      {backend.launchSource ? <p>Ревизия {backend.launchSource.revision.slice(0, 12)} · отпечаток исходников при запуске {backend.launchSource.sourceHash.slice(0, 12)}{backend.launchSource.dirty ? " · были локальные правки" : ""}</p> : <p>Сведения об исходниках запуска недоступны.</p>}
    </details> : null}
    {!browser ? <WorkshopSentinel apiBase={apiBase} /> : null}
    {!browser ? <WorkshopComponents apiBase={apiBase} /> : null}
    {!browser ? <Folded summary="Применить изменения" className=""><WorkshopApplyPanel apiBase={apiBase} /></Folded> : null}
    {incompatible && !offline && <span role="alert">Версии интерфейса и сервера несовместимы. Для новых функций SnarkBrowser требуется обновить сервер.</span>}
    {published && published !== frontend && <button type="button" onClick={() => location.reload()}>Загрузить новый интерфейс</button>}
  </div>;
}
