import { dataMessages, type DataSnapshot } from "./workshopResource";

export function WorkshopDataNotice({ data }: { data: DataSnapshot<unknown> }) {
  if (data.state === "ready" || data.state === "empty") return null;
  return <div className="workshopDataNotice" role="status">
    {dataMessages[data.state]}
    {data.state === "stale" && data.updatedAt !== undefined ? <> Последнее обновление в {new Date(data.updatedAt).toLocaleString("ru-RU")}.</> : null}
    {data.detail ? <details><summary>Подробности</summary><div>{data.detail}</div></details> : null}
  </div>;
}
