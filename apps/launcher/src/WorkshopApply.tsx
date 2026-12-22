import { useState } from "react";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import { Folded, useWorkshopResource } from "./workshopActivity";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import { humanError } from "./workshopResource";

type Step = { id: string; label: string; state: "pending" | "running" | "done" | "failed"; detail?: string };
export type ApplyRun = { id: string; state: "running" | "waiting_work" | "restarting" | "done" | "failed" | "cancelled"; startedAt: string; finishedAt?: string; reason?: string; steps: Step[] };
type Plan = { steps: Array<{ id: string; label: string; why: string }>; manual: Array<{ id: string; label: string; reason: string }>; working: Array<{ id: string; title: string }>; notes: string[] };
type Entry = { at: string; source: string; text: string; ok?: boolean };

const ACTIVE = ["running", "waiting_work", "restarting"];
const MARK: Record<Step["state"], string> = { pending: "·", running: "…", done: "✓", failed: "✗" };
const when = (at: string) => new Date(at).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
export function runTitle(run: ApplyRun): string {
  return { running: "Применяю изменения", waiting_work: "Жду, пока закончатся текущие поручения. Новые не начинаются.", restarting: "SnarkRoute перезапускается, страница вернётся сама",
    done: `Применено ${when(run.finishedAt ?? run.startedAt)}`, failed: `Остановлено ${when(run.finishedAt ?? run.startedAt)}`, cancelled: `Отменено ${when(run.finishedAt ?? run.startedAt)}` }[run.state];
}

function Journal({ apiBase }: { apiBase: string }) {
  const { revision } = useOwnerSession(), url = "/api/system/changes/journal";
  const view = useWorkshopResource(apiBase + url + "@" + revision, signal => workshopRequest<{ entries: Entry[] }>(apiBase, url, { signal }, true), { interval: 120_000 });
  return <><WorkshopDataNotice data={view} />
    {view.value ? view.value.entries.length ? <ul>{view.value.entries.map((entry, index) => <li key={index}>{entry.ok === false ? "✗ " : entry.ok ? "✓ " : ""}{when(entry.at)} · {entry.text}</li>)}</ul> : <p>Записей пока нет.</p> : null}</>;
}

/** One command for everything that runs older code than the disk holds. The plan is read before the button can be pressed. */
export function WorkshopApplyPanel({ apiBase }: { apiBase: string }) {
  const { revision, hasToken } = useOwnerSession(), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const planUrl = "/api/system/changes", runUrl = planUrl + "/run";
  const plan = useWorkshopResource(apiBase + planUrl + "@" + revision, signal => workshopRequest<{ plan: Plan; run: ApplyRun | null }>(apiBase, planUrl, { signal }, true, 60_000), { enabled: hasToken, interval: 180_000 });
  const live = useWorkshopResource(apiBase + runUrl + "@" + revision, signal => workshopRequest<{ run: ApplyRun | null }>(apiBase, runUrl, { signal }, true),
    { enabled: hasToken, interval: data => data?.run && ACTIVE.includes(data.run.state) ? 2_000 : 60_000 });
  const run = live.value?.run, active = Boolean(run && ACTIVE.includes(run.state)), data = plan.value?.plan;
  const act = async (path: string) => {
    setBusy(true); setError("");
    try { await workshopRequest(apiBase, planUrl + path, { method: "POST", body: "{}" }, true, 60_000); live.refresh(); }
    catch (reason) { setError(humanError(reason)); }
    finally { setBusy(false); }
  };
  if (!hasToken) return <p>План изменений доступен после входа владельца.</p>;
  return <div className="workshopApply">
    {run ? <>
      <p role="status"><strong>{runTitle(run)}</strong>{run.reason ? `. ${run.reason}` : ""}</p>
      {active || run.state === "failed" ? <ol>{run.steps.map(step => <li key={step.id}>{MARK[step.state]} {step.label}{step.detail && step.detail !== run.reason ? ` · ${step.detail}` : ""}</li>)}</ol> : null}
      {run.state === "failed" ? <p>Остальное не тронуто. Если новая версия работает плохо, вернуться к проверенной: <code>node scripts/workshop-rollback.mjs</code></p> : null}
      {run.state === "running" || run.state === "waiting_work" ? <button type="button" disabled={busy} onClick={() => void act("/cancel")}>Остановить после этого шага</button> : null}
    </> : null}
    {active ? null : <>
      {plan.value ? null : <WorkshopDataNotice data={plan} />}
      {data ? data.steps.length ? <>
        <p>Будет сделано по порядку:</p>
        <ol>{data.steps.map(step => <li key={step.id}>{step.label} · {step.why}</li>)}</ol>
        {data.working.length ? <p>Сейчас работают: {data.working.map(task => task.title).join(", ")}. Перезапуск дождётся их.</p> : null}
        <button type="button" disabled={busy || plan.state !== "ready"} onClick={() => void act("/apply").then(plan.refresh)}>Применить изменения</button>
      </> : <p>Всё запущенное соответствует коду. Применять нечего.</p> : null}
      {data?.manual.length ? <><p>Сделать самому:</p><ul>{data.manual.map(item => <li key={item.id + item.reason}>{item.label} · {item.reason}</li>)}</ul></> : null}
      {data?.notes.map(note => <p key={note}>{note}</p>)}
    </>}
    {error ? <p role="alert">{error}</p> : null}
    <Folded summary="Журнал перезапусков, обновлений и откатов" className=""><Journal apiBase={apiBase} /></Folded>
  </div>;
}
