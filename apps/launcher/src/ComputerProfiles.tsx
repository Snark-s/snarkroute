import { useState } from "react";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import { useWorkshopResource } from "./workshopActivity";
import { WorkshopDataNotice } from "./WorkshopDataNotice";

type Settings = { minutes: number; reserveRamMiB: number; reserveVramMiB: number; maxLight: number };
type Profile = { id: string; label: string; settings: Settings };

const fields: Array<[keyof Settings, string, number]> = [
  ["minutes", "Длительность в минутах, 0 до смены режима", 10080],
  ["reserveRamMiB", "Оставить свободными RAM, МиБ", 1048576],
  ["reserveVramMiB", "Оставить свободными VRAM, МиБ", 1048576],
  ["maxLight", "Одновременные лёгкие фоновые задачи", 64],
];

function ProfileEdit({ apiBase, profile, onDone }: { apiBase: string; profile: Profile; onDone: () => void }) {
  const [draft, setDraft] = useState(profile.settings);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function change(apply: boolean) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      const path = "/api/agent-ops/mode/profiles/" + encodeURIComponent(profile.id);
      if (!apply || fields.some(([name]) => profile.settings[name] !== draft[name])) {
        await workshopRequest(apiBase, path, { method: "PUT", body: JSON.stringify(draft) }, true);
      }
      if (apply) {
        await workshopRequest(apiBase, path + "/apply", { method: "POST" }, true);
        window.dispatchEvent(new Event("snarkroute:agent-ops-changed"));
      }
      setMessage(apply ? "Профиль действует." : "Настройки профиля сохранены.");
      onDone();
    } catch (reason) { setMessage(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }
  return <form onSubmit={event => { event.preventDefault(); void change(false); }}>
    <p>Настройки влияют на допуск следующих задач. Работающие приложения продолжают работу.</p>
    <div className="workshopTaskConditions"><div>{fields.map(([name, label, max]) => <label key={name}>{label}
      <input type="number" min={0} max={max} required step={1} value={Number.isFinite(draft[name]) ? draft[name] : ""} disabled={busy}
        onChange={event => setDraft(previous => ({ ...previous, [name]: event.target.valueAsNumber }))} />
    </label>)}</div></div>
    <div className="secretaryForm">
      <button className="secretaryButton" type="submit" disabled={busy}>Сохранить настройки</button>
      <button className="secretaryButton primary" type="button" disabled={busy || fields.some(([name, , max]) => !Number.isInteger(draft[name]) || draft[name] < 0 || draft[name] > max)}
        onClick={() => void change(true)}>Применить профиль</button>
    </div>
    {message ? <p role="status">{message}</p> : null}
  </form>;
}

function WatchedApps({ apiBase, apps, onDone }: { apiBase: string; apps: string[]; onDone: () => void }) {
  const [text, setText] = useState(apps.join(", "));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function save(reset: boolean) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      const names = reset ? null : text.split(",").map(name => name.trim()).filter(Boolean);
      const result = await workshopRequest<{ watchedApps: string[] }>(apiBase, "/api/agent-ops/mode/watched-apps", {
        method: "PUT", body: JSON.stringify({ apps: names }),
      }, true);
      setText(result.watchedApps.join(", "));
      setMessage("Список сохранён.");
      onDone();
    } catch (reason) { setMessage(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }
  return <details><summary>Наблюдение за нагрузкой приложений</summary>
    <form onSubmit={event => { event.preventDefault(); void save(false); }}>
      <p>Диспетчер учитывает измеренную нагрузку этих процессов при подготовке новых задач.</p>
      <label>Имена процессов через запятую
        <textarea rows={3} maxLength={3200} disabled={busy} value={text} onChange={event => setText(event.target.value)} />
      </label>
      <div className="secretaryForm">
        <button type="submit" className="secretaryButton" disabled={busy}>Сохранить список</button>
        <button type="button" className="secretaryButton" disabled={busy} onClick={() => void save(true)}>Восстановить список по умолчанию</button>
      </div>
      {message ? <p role="status">{message}</p> : null}
    </form>
  </details>;
}

export function ComputerProfiles({ apiBase, owner }: { apiBase: string; owner: boolean }) {
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const { revision } = useOwnerSession();
  const path = "/api/agent-ops/mode/profiles";
  const query = useWorkshopResource(apiBase + path + "@" + revision,
    signal => workshopRequest<{ profiles: Profile[]; active?: string; watchedApps: string[] }>(apiBase, path, { signal }, true),
    { enabled: owner && open, interval: 60_000 });
  const selected = query.value?.profiles.find(profile => profile.id === (selectedId || query.value?.active)) ?? query.value?.profiles[0];
  return <details className="workshopDeskCard workshopDataNotice" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Профили ресурсов</summary>
    {open && !owner ? <p>Профили доступны после входа.</p> : null}
    {open && owner ? <WorkshopDataNotice data={query} /> : null}
    {open && owner && selected && query.state === "ready" ? <>
      <label>Профиль <select value={selected.id} onChange={event => setSelectedId(event.target.value)}>
        {query.value?.profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.label}{profile.id === query.value?.active ? " · действует" : ""}</option>)}
      </select></label>
      <ProfileEdit key={selected.id} profile={selected} apiBase={apiBase} onDone={query.refresh} />
      {query.value?.watchedApps ? <WatchedApps apiBase={apiBase} apps={query.value.watchedApps} onDone={query.refresh} /> : null}
    </> : null}
  </details>;
}
