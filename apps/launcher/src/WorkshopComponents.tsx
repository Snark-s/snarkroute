import { useState } from "react";
import { useWorkshopResource } from "./workshopActivity";
import { readWorkshopJson } from "./workshopResource";
import { WorkshopDataNotice } from "./WorkshopDataNotice";

export type ComponentVersion = {
  id: string; label: string; installed: boolean; version?: string; revision?: string; changedAt?: string; localChanges?: number;
  process: "running" | "not_found" | "unknown"; startedAt?: string; restart: "needed" | "no" | "unknown"; reason?: string;
};
const day = (value: string) => new Date(value).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

/** One readable line per application; unknown facts are left out instead of being guessed. */
export function componentLine(item: ComponentVersion): string {
  if (!item.installed) return "папка не найдена";
  return [
    item.version && `версия ${item.version}`, item.revision && `Git ${item.revision.slice(0, 8)}`,
    item.changedAt && `код от ${day(item.changedAt)}`,
    item.localChanges ? `незакоммиченных файлов: ${item.localChanges}` : undefined,
    item.process === "running" ? (item.startedAt ? `запущено ${day(item.startedAt)}` : "запущено") : item.process === "not_found" ? "процесс не найден" : "процесс не проверен",
  ].filter(Boolean).join(" · ");
}
export const orderComponents = (items: ComponentVersion[]) => {
  const rank = (item: ComponentVersion) => item.restart === "needed" ? 0 : item.process === "running" ? 1 : 2;
  return [...items].sort((a, b) => rank(a) - rank(b));
};

export function WorkshopComponents({ apiBase }: { apiBase: string }) {
  const [open, setOpen] = useState(false);
  const url = apiBase + "/api/system/versions";
  const view = useWorkshopResource(url, signal => readWorkshopJson<{ checkedAt: string; components: ComponentVersion[] }>(url, { signal }), { enabled: open, interval: 120_000 });
  const items = orderComponents(view.value?.components ?? []), stale = items.filter(item => item.restart === "needed").length;
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Версии приложений</summary>
    {open ? <>
      <WorkshopDataNotice data={view} />
      {items.length ? <>
        <p>{stale ? `Требуют перезапуска: ${stale}` : "Запущенные программы не старше своего кода."}</p>
        <ul>{items.map(item => <li key={item.id}>{item.label} · {componentLine(item)}
          {item.restart === "needed" ? <strong> · требуется перезапуск{item.reason ? ` (${item.reason})` : ""}</strong> : null}</li>)}</ul>
      </> : null}
    </> : null}
  </details>;
}
