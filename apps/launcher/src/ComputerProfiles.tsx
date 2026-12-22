import { humanError } from "./workshopResource";
import { useEffect, useRef, useState } from "react";
import type { AgentOpsStatus } from "./AgentOpsPanel";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import { useWorkshopResource } from "./workshopActivity";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import { memoryReleaseEstimate } from "./DesktopMemoryPanel";

type Settings = { minutes: number; reserveRamMiB: number; reserveVramMiB: number; maxLight: number };
type Profile = { id: string; label: string; settings: Settings; heavy?: boolean };
type Resources = AgentOpsStatus["resources"];
type Answer = { granted: boolean; reason?: string };
type Preview = { measured: { memory: { totalMiB: number; freeMiB: number }; gpu?: { totalMiB: number; freeMiB: number } }; typical: { heavyVramMiB: number; heavyRamMiB: number }; heavy: Answer; light: Answer; heavyNow: Answer; running: string[];
  models: Array<{ id: string; label: string; models: string[]; vramMiB: number }>; releaseIdleModels: boolean };
type Rule = { gpuPercent?: number; cpuPercent?: number; holdWhenOpen?: boolean };
type Released = { at: string; label: string; models: string[]; vramMiB?: number; why: string; confirmed: boolean; error?: string };
type Watching = { watchedApps: string[]; rules?: Record<string, Rule>; releaseIdleModels?: boolean; releases?: Released[] };
type Memory = { freeRam: number; gpuFree: number | null; plan: string[]; items: Array<{ id: string; name: string; reason: string; privateRam: number | null; vram: number | null }> };
const gb = (mib: number | null | undefined) => mib == null ? "нет измерения" : (mib / 1024).toFixed(1) + " ГБ";

/** Measured on the left, forecast on the right, and nothing is closed from here. */
function Consequences({ apiBase, profile, draft }: { apiBase: string; profile: Profile; draft: Settings }) {
  const [asked, setAsked] = useState(draft);
  useEffect(() => { const timer = setTimeout(() => setAsked(draft), 400); return () => clearTimeout(timer); }, [draft]);
  const valid = fields.every(([name, , max]) => Number.isInteger(asked[name]) && asked[name] >= 0 && asked[name] <= max);
  const path = "/api/agent-ops/mode/profiles/" + encodeURIComponent(profile.id) + "/preview", { revision } = useOwnerSession();
  const look = useWorkshopResource(apiBase + path + "@" + revision + JSON.stringify(asked), signal => workshopRequest<{ preview: Preview }>(apiBase, path, { method: "POST", signal, body: JSON.stringify({ settings: asked }) }, true), { enabled: valid, interval: 60_000 });
  const [memory, setMemory] = useState<Memory>(), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const count = async () => { setBusy(true); setError(""); try { setMemory(await workshopRequest<Memory>(apiBase, "/api/agent-ops/desktop-memory", {}, true, 40_000)); } catch (reason) { setError(humanError(reason)); } finally { setBusy(false); } };
  const plan = memory?.items.filter(item => memory.plan.includes(item.id)) ?? [], freed = memoryReleaseEstimate(plan), view = look.value?.preview;
  const say = (answer: Answer) => answer.granted ? "начнётся" : `подождёт. ${answer.reason ?? ""}`;
  return <div className="workshopForecast" aria-label="Последствия профиля">
    {view ? <>
      <p><strong>Измерено.</strong> Свободно RAM {gb(view.measured.memory.freeMiB)} из {gb(view.measured.memory.totalMiB)}, VRAM {view.measured.gpu ? `${gb(view.measured.gpu.freeMiB)} из ${gb(view.measured.gpu.totalMiB)}` : "нет измерения"}.</p>
      <p><strong>Прогноз.</strong> Тяжёлая фоновая задача на {view.typical.heavyVramMiB ? `${gb(view.typical.heavyVramMiB)} VRAM и ` : ""}{gb(view.typical.heavyRamMiB)} RAM {say(view.heavy)}{view.heavy.granted === view.heavyNow.granted ? " Сейчас так же." : view.heavyNow.granted ? " Сейчас она бы началась." : " Сейчас она бы ждала."}</p>
      <p>Лёгкая фоновая задача {say(view.light)}</p>
      {view.running.length ? <p>Уже идёт и не прервётся: {view.running.join("; ")}.</p> : null}
      {view.models.length ? <p>Простаивают в памяти: {view.models.map(row => `${row.label} · ${row.models.join(", ")} · ${gb(row.vramMiB)} VRAM`).join("; ")}. {view.releaseIdleModels ? "Освободятся сами, когда начнёшь работать в тяжёлой программе." : "Автоматическое освобождение выключено."}</p> : null}
    </> : <WorkshopDataNotice data={look} />}
    <button type="button" className="secretaryButton" disabled={busy} onClick={() => void count()}>{busy ? "Считаю процессы…" : "Посчитать, сколько освободит закрытие приложений"}</button>
    {error ? <p role="alert">{error}</p> : null}
    {memory ? <div role="status"><p><strong>Прогноз освобождения.</strong> {plan.length ? `RAM ${gb(freed.ram)}, VRAM ${gb(freed.vram)}. Точное число станет известно после закрытия.` : "В плане нет запущенных приложений."} Сам профиль ничего не закрывает.</p>
      <ul>{plan.map(item => <li key={item.id}><strong>{item.name}</strong> · RAM {gb(item.privateRam)} · VRAM {gb(item.vram)} · {item.reason}</li>)}</ul></div> : null}
  </div>;
}

function estimate(memory: { totalMiB: number; usedMiB: number } | undefined, reserve: number) {
  if (!memory || !Number.isFinite(memory.totalMiB) || !Number.isFinite(memory.usedMiB) ||
      memory.totalMiB <= 0 || memory.usedMiB < 0 || memory.usedMiB > memory.totalMiB) return "нет свежих данных";
  const free = Math.floor(memory.totalMiB - memory.usedMiB);
  if (!Number.isInteger(reserve) || reserve < 0) return "проверьте резерв";
  return `свободно ${free} МиБ, после резерва останется ${Math.max(0, free - reserve)} МиБ`;
}

const fields: Array<[keyof Settings, string, number]> = [
  ["minutes", "Длительность в минутах, 0 до смены режима", 10080],
  ["reserveRamMiB", "Оставить свободными RAM, МиБ", 1048576],
  ["reserveVramMiB", "Оставить свободными VRAM, МиБ", 1048576],
  ["maxLight", "Одновременные лёгкие фоновые задачи", 64],
];

function ProfileEdit({ apiBase, profile, resources, onDone }: { apiBase: string; profile: Profile; resources: Resources; onDone: () => void }) {
  const [draft, setDraft] = useState(profile.settings);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function change(apply: boolean) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      const path = "/api/agent-ops/mode/profiles/" + encodeURIComponent(profile.id);
      if (apply) {
        await workshopRequest(apiBase, path + "/apply", { method: "POST", body: JSON.stringify({ settings: draft }) }, true);
        window.dispatchEvent(new Event("snarkroute:agent-ops-changed"));
      } else {
        await workshopRequest(apiBase, path, { method: "PUT", body: JSON.stringify(draft) }, true);
      }
      setMessage(apply ? "Профиль действует." : "Настройки профиля сохранены.");
      onDone();
    } catch (reason) { setMessage(humanError(reason)); }
    finally { setBusy(false); }
  }
  return <form onSubmit={event => { event.preventDefault(); void change(false); }}>
    <p>Настройки влияют на допуск следующих задач. Работающие приложения продолжают работу.</p>
    <div className="workshopTaskConditions"><div>{fields.map(([name, label, max]) => <label key={name}>{label}
      <input type="number" min={0} max={max} required step={1} value={Number.isFinite(draft[name]) ? draft[name] : ""} disabled={busy}
        onChange={event => setDraft(previous => ({ ...previous, [name]: event.target.valueAsNumber }))} />
    </label>)}</div></div>
    <div aria-live="polite">
      <p>RAM · {estimate(resources?.memory, draft.reserveRamMiB)}</p>
      <p>VRAM · {estimate(resources?.gpu, draft.reserveVramMiB)}</p>
      {profile.heavy === false ? <p>Новые тяжёлые фоновые задачи будут ждать.</p> : null}
      {draft.maxLight === 0 ? <p>Новые лёгкие фоновые задачи будут ждать.</p> : null}
      <p>Это оценка по выбранным настройкам. Диспетчер проверит нагрузку при запуске задачи.</p>
    </div>
    <Consequences apiBase={apiBase} profile={profile} draft={draft} />
    <p><a href="/desktop-memory">Выбрать процессы, исключить лишние, закрыть и вернуть приложения</a></p>
    <div className="secretaryForm">
      <button className="secretaryButton" type="submit" disabled={busy}>Сохранить настройки</button>
      <button className="secretaryButton primary" type="button" disabled={busy || fields.some(([name, , max]) => !Number.isInteger(draft[name]) || draft[name] < 0 || draft[name] > max)}
        onClick={() => void change(true)}>Применить профиль</button>
    </div>
    {message ? <p role="status">{message}</p> : null}
  </form>;
}

function WatchedApps({ apiBase, watching, onDone }: { apiBase: string; watching: Watching; onDone: () => void }) {
  const apps = watching.watchedApps;
  const [text, setText] = useState(apps.join(", "));
  const [rules, setRules] = useState(watching.rules ?? {}), [release, setRelease] = useState(watching.releaseIdleModels !== false), [app, setApp] = useState("");
  const names = [...new Set(text.split(",").map(name => name.trim().toLowerCase().replace(/\.exe$/, "").trim()).filter(Boolean))], picked = names.includes(app) ? app : names[0] ?? "", rule = rules[picked] ?? {};
  const edit = (change: Rule) => setRules({ ...rules, [picked]: { ...rule, ...change } });
  const share = (value: string) => value && Number.isInteger(Number(value)) ? Math.min(100, Math.max(1, Number(value))) : undefined;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function save(reset: boolean) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      const sent = reset ? null : text.split(",").map(name => name.trim()).filter(Boolean);
      const result = await workshopRequest<Watching>(apiBase, "/api/agent-ops/mode/watched-apps", {
        method: "PUT", body: JSON.stringify(reset ? { apps: null } : { apps: sent, rules: Object.fromEntries(Object.entries(rules).filter(([name]) => names.includes(name))), releaseIdleModels: release }),
      }, true);
      setText(result.watchedApps.join(", ")); setRules(result.rules ?? {}); setRelease(result.releaseIdleModels !== false);
      setMessage("Список сохранён.");
      onDone();
    } catch (reason) { setMessage(humanError(reason)); }
    finally { setBusy(false); }
  }
  return <details><summary>Наблюдение за нагрузкой приложений</summary>
    <form onSubmit={event => { event.preventDefault(); void save(false); }}>
      <p>Диспетчер учитывает измеренную нагрузку этих процессов при подготовке новых задач.</p>
      <label>Имена процессов через запятую
        <textarea className="workshopAppNames" rows={3} maxLength={3200} disabled={busy} value={text} onChange={event => setText(event.target.value)} />
      </label>
      {picked ? <fieldset className="workshopAppRule" disabled={busy}><legend>Своё правило для программы</legend>
        <label>Программа <select value={picked} onChange={event => setApp(event.target.value)}>{names.map(name => <option key={name} value={name}>{name}{rules[name] && Object.values(rules[name]!).some(Boolean) ? " · своё правило" : ""}</option>)}</select></label>
        <label>Занята при GPU, % <input type="number" min={1} max={100} placeholder="15" value={rule.gpuPercent ?? ""} onChange={event => edit({ gpuPercent: share(event.target.value) })} /></label>
        <label>Занята при процессоре, % <input type="number" min={1} max={100} placeholder="25" value={rule.cpuPercent ?? ""} onChange={event => edit({ cpuPercent: share(event.target.value) })} /></label>
        <label><input type="checkbox" checked={Boolean(rule.holdWhenOpen)} onChange={event => edit({ holdWhenOpen: event.target.checked || undefined })} /> Пока открыта, тяжёлые фоновые задачи ждут</label>
      </fieldset> : null}
      <label><input type="checkbox" checked={release} disabled={busy} onChange={event => setRelease(event.target.checked)} /> Освобождать простаивающие локальные модели, когда я начинаю работать в этих программах</label>
      {watching.releases?.length ? <details><summary>Освобождённые модели · {watching.releases.length}</summary><ul>{watching.releases.map(row => <li key={row.at + row.label}>{new Date(row.at).toLocaleString("ru-RU")} · {row.label} · {row.models.join(", ")}{row.vramMiB ? ` · ${gb(row.vramMiB)}` : ""} · из-за {row.why} · {row.confirmed ? "память освобождена" : row.error ?? "не подтверждено"}</li>)}</ul></details> : null}
      <div className="secretaryForm">
        <button type="submit" className="secretaryButton" disabled={busy}>Сохранить список</button>
        <button type="button" className="secretaryButton" disabled={busy} onClick={() => void save(true)}>Восстановить список по умолчанию</button>
      </div>
      {message ? <p role="status">{message}</p> : null}
    </form>
  </details>;
}

export function ComputerProfiles({ apiBase, owner, resources, preselect }: { apiBase: string; owner: boolean; resources: Resources; preselect?: string }) {
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const block = useRef<HTMLDetailsElement>(null);
  useEffect(() => { if (!preselect || !block.current) return; setSelectedId(preselect); block.current.open = true; block.current.scrollIntoView({ block: "start" }); }, [preselect]);
  const { revision } = useOwnerSession();
  const path = "/api/agent-ops/mode/profiles";
  const query = useWorkshopResource(apiBase + path + "@" + revision,
    signal => workshopRequest<{ profiles: Profile[]; active?: string } & Watching>(apiBase, path, { signal }, true),
    { enabled: owner && open, interval: 60_000 });
  const selected = query.value?.profiles.find(profile => profile.id === (selectedId || query.value?.active)) ?? query.value?.profiles[0];
  return <details ref={block} className="workshopDeskCard workshopDataNotice" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Профили ресурсов</summary>
    {open && !owner ? <p>Профили доступны после входа.</p> : null}
    {open && owner ? <WorkshopDataNotice data={query} /> : null}
    {open && owner && selected && query.state === "ready" ? <>
      <label>Профиль <select value={selected.id} onChange={event => setSelectedId(event.target.value)}>
        {query.value?.profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.label}{profile.id === query.value?.active ? " · действует" : ""}</option>)}
      </select></label>
      <ProfileEdit key={selected.id + JSON.stringify(selected.settings)} profile={selected} resources={resources} apiBase={apiBase} onDone={query.refresh} />
      {query.value?.watchedApps ? <WatchedApps apiBase={apiBase} watching={query.value} onDone={query.refresh} /> : null}
    </> : null}
  </details>;
}
