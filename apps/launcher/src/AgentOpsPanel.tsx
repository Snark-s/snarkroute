import { humanError } from "./workshopResource";
import { taskUrl } from "./tasksModel";
import { gaugeWindows, memoryPercent, validPercent, type QuotaReading } from "./dashboardReadings";
import { ProgressNote, TaskLinks } from "./TaskLinks";
import { TaskBudgetEditor, TaskClarifyControl, TaskReworkControl, TaskTree } from "./TaskTree";
import { ResultFiles, ResultMedia, OpenFolder } from "./TaskResults";
import type { TaskRelations } from "./tasksModel";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import { useWorkshopResource, usePanelPolling } from "./workshopActivity";
import { useOwnerSession, workshopRequest } from "./ownerSession";
export { OwnerLoginRequired, ownerHeaders, redeemOwnerCode, requestOwnerLogin } from "./ownerSession";
import { requestOwnerLogin } from "./ownerSession";
import { useCallback, useEffect, useState } from "react";
import { AutomationPolicyPanel, type AutomationPolicy } from "./AutomationPolicyPanel";
import { DesktopMemoryPanel } from "./DesktopMemoryPanel";
import { AutoIntegrationSwitch } from "./AutoIntegrationSwitch";
import { JudgePanel } from "./JudgePanel";
import { ArrowLeft, ArrowUpRight, Ban, CalendarClock, Cpu, FileText, ListChecks, LoaderCircle, Lock, MemoryStick, Plus, ScrollText, Trash2 } from "lucide-react";
import { continueWithAdditionalAttempt, subscriptionStepsExhausted } from "./task-attempt-control";
import { AdvancedDispatchPanel, AdvancedExecutorsSettings } from "./AdvancedDispatch";

type Mode = "owner_busy" | "background" | "free";
type ScheduleRule = { id: string; days: number[]; from: string; to: string; mode: Mode; label?: string };
type Criterion = { id: string; description: string; required?: boolean; review: string; unverifiableReason?: string };
type Review = { at: string; attempt: number; decision: string; reason: string; nextStep: string; criteria: Array<{ criterionId: string; status: string; reason: string; evidenceIds: string[] }>; reviewer?: { executor: string; model?: string; level: string } };
type ChainBudget = { subscriptionRunsUsed: number; subscriptionRunsLeft: number; wallMinutesUsed: number; wallMinutesLeft: number };
type TaskBudget = { activeMinutesUsed?: number; activeMinutesLimit?: number; wallMinutesUsed: number; wallMinutesLeft: number; wallMinutesLimit: number; subscriptionRunsUsed: number; subscriptionRunsLimit: number; attemptsUsed: number; attemptsLimit: number; providerCost: number };
type TaskSummary = { view?: import("./taskGuide").TaskView; clientBound?: boolean; id: string; title: string; state: string; reason: string; executor?: string; agentId: string; priority: number; resourceOrigin?: "owner" | "agent"; depth: number; createdAt: string; updatedAt: string; lastProgress?: { at: string; kind: string }; lastSignal?: import("./tasksModel").ExecutorSignal; executorState?: string; archivedAt?: string; workdir?: string; attempts: number; nextStep?: string; nextAttemptAt?: string; lastDecision?: Review; criteria?: Criterion[]; chainBudget?: ChainBudget; taskBudget?: TaskBudget; actualModel?: string; actualProvider?: string; launchMethod?: string; handoff?: { status: { code: string; label: string }; manual: boolean; last: { executor: string; model: string; state: string } | null }; routing?: { checkedAt: string; preference: string; resourceReason?: string; candidates: Array<{ executorId: string; label: string; suitable: boolean; available?: boolean; reasons: string[]; availabilityReason?: string; model?: string; runtimeId?: string }> } };
type Lease = { id: string; holder?: string; taskId?: string; runtimeId?: string; modelId?: string; purpose: string; class: "heavy" | "light"; vramMiB: number; residentVramMiB?: number; ramMiB?: number; cpuSlots?: number; diskHeavy?: boolean; agentId: string; state: string; estimateSource: string; grantedAt?: string };
type ResourceEvent = { at: string; kind: "acquired" | "released"; lease: Lease };
type RuntimeOccupancy = { id: string; label: string; state: string; resourceClaim: "none" | "resident" | "active" | "unknown"; residentModelIds?: string[]; residentVramMiB?: Record<string,number>; residentRamMiB?: Record<string,number>; detail?: string };
type LockRecord = { key: string; ownerTaskId: string; ownerAgentId: string; state: "held" | "suspect"; acquiredAt?: string; heartbeatAt?: string; reconciliation?: { checkedAt: string; reason: string }; owner?: { title: string; state: string }; waiting?: Array<{ id: string; title: string }>; recovery?: string };
type Coverage = {
  measuredBySnarkRoute: { delegatedRuns: number; chatTurns: number; inputTokens: number; outputTokens: number; lastAt?: string; scope: string };
  providerReport: { state: string; usedPercent?: number; resetsAt?: string; source?: string; observedAt?: string; stale: boolean; scope: string } | null;
  externalUsage: { observed: false; note: string };
  ourLimits: { concurrent: number; sharedSubscriptionConcurrent: number; dailyRuns: number | null; activeRuns: number };
};
type ExecutorStatus = { id: string; label: string; tier: string; probe: { installed: boolean; authenticated: boolean | null; detail?: string; checkedAt: string } | null;
  ledger: { quota: QuotaReading; nextAttemptAt?: string; lastVerifiedAt?: string; activeRuns: number };
  coverage?: Coverage;
  availability: { usable: boolean; reason?: string } };
type OwnerActivity = { busy: boolean; confidence: "measured" | "unknown"; reasons: string[]; signals: string[]; sampledAt?: string };
export type AgentOpsStatus = {
  automationPolicy?: AutomationPolicy;
  judge?: import("../../server/src/agent-ops/acceptance-judge").JudgeSettings;
  autoIntegration?: import("../../server/src/agent-ops/auto-integration").AutoIntegrationView;
  identity?: {kind:string};
  mode: { mode: Mode; label: string; source: string; reason: string; localTime: string; until?: string };
  manual: { mode: Mode; until?: string | null } | null;
  schedule: ScheduleRule[];
  ownerApps: string[];
  ownerActivity?: OwnerActivity;
  resources: { gpu?: { totalMiB: number; usedMiB: number; utilizationPercent: number }; memory: { totalMiB: number; usedMiB: number }; cpuCount: number } | null;
  leases: Lease[];
  resourceEvents?: ResourceEvent[];
  locks: LockRecord[];
  runtimeVersion?: { startedAt?: string };
  queue: { counts: Record<string, number>; active: number; changes?: number };
  executors: ExecutorStatus[];
  tasks: TaskSummary[];
};
type TaskDetail = { task: TaskSummary & { contract?: { originalGoal: string; expectedResult: string; revision: number; criteria: Criterion[] }; reviews?: Review[];
  evidence?: Array<{ id: string; attempt: number; criterionId: string; observedAt: string; source: string; ok: boolean; detail: string; content?: string; digest: string }>;
  effects?: Array<{ key: string; state: string; detail?: string }>; reviewRuns?: Array<{ executor: string; model?: string; level: string; outcome?: string; error?: string }>;
  result?: { summary: string; changedFiles: string[]; checks: Array<{ ok: boolean; detail: string; check: { type: string; command?: string; path?: string } }>; branch?: string; artifactPath?: string } };
  chainBudget?: ChainBudget;
  relations?: TaskRelations;
  eventIssues?: { invalid?: number; unreadable?: boolean };
  events: Array<{ at: string; type: string; message: string }>; summary?: TaskSummary };

export const MODE_LABELS: Record<Mode, string> = { owner_busy: "Компьютер нужен мне", background: "Можно работать в фоне", free: "Компьютер свободен" };
const STATE_LABELS: Record<string, string> = {
  queued: "в очереди", waiting_window: "ждёт рабочего окна", waiting_resources: "ждёт ресурсов", waiting_executor: "ждёт исполнителя", running: "выполняется",
  blocked: "заблокирована", failed: "ошибка", cancelled: "отменена", paused: "приостановлена", unknown_outcome: "неизвестный исход", awaiting_verification: "ждёт проверки", verified: "принята"
};
const DECISIONS: Record<string, string> = { accept: "принять", continue: "продолжить", change_approach: "сменить подход или исполнителя", wait_resource: "ожидать ресурс", blocked: "заблокировано", owner_action: "требуется действие владельца" };
const VERDICTS: Record<string, string> = { confirmed: "подтверждён", missing: "не выполнен", unverifiable: "не проверен" };
const DAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const TERMINAL = new Set(["verified", "failed", "cancelled"]);

export async function call<T>(apiBase: string, path: string, init?: RequestInit): Promise<T> {
  const modeTransition = ["/mode", "/desktop-memory/release", "/desktop-memory/restore"].includes(path);
  return workshopRequest<T>(apiBase, "/api/agent-ops" + path, init, (init?.method ?? "GET") !== "GET", modeTransition ? 90_000 : 20_000);
}

export function AdditionalAttemptControl({apiBase,task,onDone}:{apiBase:string;task:{id:string;state:string;executor?:string;taskBudget?:{attemptsUsed:number;attemptsLimit:number;subscriptionRunsUsed:number;subscriptionRunsLimit:number}};onDone:()=>void}) {
  const [note,setNote]=useState("Продолжи эту же задачу с сохранением истории, использованных шагов, квитанций и защиты от повторов. Сначала заново проверь фактическое состояние разрешёнными инструментами. Заверши незакрытые критерии исходного поручения; защищённый пункт не отменяет работу над независимыми разрешёнными пунктами. Старый отчёт и квитанция команды не доказывают сохранённый результат. Не расширяй полномочия и не создавай новую задачу для обнуления бюджета. Работай в пределах оставшихся подписочных шагов, сохрани минимум один шаг общему Приёмщику и передай результат на независимую проверку."),[busy,setBusy]=useState(false),[error,setError]=useState("");
  if(task.state!=="blocked"||!task.taskBudget)return null;
  const budget=task.taskBudget,extra=budget.attemptsUsed>=budget.attemptsLimit,stepsExhausted=subscriptionStepsExhausted(task,budget);
  return <details open className="opsTask" id={`attempt-${task.id}`}><summary><strong>{extra?"Разрешить одну дополнительную попытку":"Продолжить с уточнением"}</strong></summary>
    <p>Использовано попыток: {budget.attemptsUsed}/{budget.attemptsLimit}. Подписочные шаги: {budget.subscriptionRunsUsed}/{budget.subscriptionRunsLimit}.</p>
    <p>{extra?`Предел попыток станет ${budget.attemptsLimit+1}. `:"Выделенная попытка ещё доступна. "}История, использованные шаги и общий подписочный лимит сохранятся. Результат проверит общий Приёмщик.</p>
    {stepsExhausted?<p role="status">Подписочный бюджет исчерпан. Дополнительная попытка не добавляет шаги; для продолжения требуется отдельное решение владельца о бюджете.</p>:null}
    <form onSubmit={event=>{event.preventDefault();if(busy)return;setBusy(true);setError("");void continueWithAdditionalAttempt(task.id,note,(path,init)=>call(apiBase,path,init)).catch(reason=>setError(humanError(reason))).finally(()=>{setBusy(false);onDone();});}}>
      <textarea aria-label={`Уточнение владельца для ${task.id}`} placeholder="Основание владельца и конкретный следующий шаг исполнителю" rows={5} maxLength={6000} required value={note} onChange={event=>setNote(event.target.value)} />
      <button type="submit" className="secretaryButton" disabled={busy||!note.trim()||stepsExhausted}>{busy?"Сохраняю решение…":extra?"Разрешить одну попытку и продолжить":"Продолжить с уточнением"}</button>
      {error?<p className="errorBanner" role="alert">{error}</p>:null}
    </form>
  </details>;
}

/** Shared by the header, resources and task views, with cache isolation per owner session. */
export function useAgentOpsStatus(apiBase: string) {
  const { revision } = useOwnerSession();
  const data = useWorkshopResource(
    apiBase + "/api/agent-ops/status?" + revision,
    signal => call<AgentOpsStatus>(apiBase, "/status", { signal }),
    // A task just sent is still «queued» at the first reading: without it the start and the end were seen 15 seconds late.
    { interval: status => status?.queue.counts.running || status?.queue.counts.awaiting_verification || status?.queue.counts.queued ? 3000 : 15_000, changeEvent: "snarkroute:agent-ops-changed" },
  );
  // The server says how many times a task changed state. A new number makes every open task view read at once,
  // instead of waiting for its own slower turn; the first number of a server only sets the starting point.
  const changes = data.value ? `${data.value.runtimeVersion?.startedAt ?? ""}#${data.value.queue.changes ?? ""}` : undefined;
  useEffect(() => { if (changes && queueChanged(changes)) changed(); }, [changes]);
  return { status: data.value, error: data.detail ?? "", loading: data.state === "loading", data };
}
let seenChanges: string | undefined;
/** True once per change, however many panels share the status. */
export function queueChanged(next: string): boolean {
  if (next === seenChanges) return false;
  const known = seenChanges !== undefined;
  seenChanges = next;
  return known;
}
const changed = () => window.dispatchEvent(new Event("snarkroute:agent-ops-changed"));

/** Usable now = found on this computer, signed in where needed, and no limit or pause in the ledger. */
function executorUsable(executor: ExecutorStatus): { usable: boolean; reason: string } {
  if (!executor.probe) return { usable: false, reason: "ещё не проверялся" };
  if (!executor.probe.installed) return { usable: false, reason: executor.probe.detail ?? "не обнаружен" };
  if (executor.probe.authenticated === false) return { usable: false, reason: executor.probe.detail ?? "нет входа по подписке" };
  return executor.availability.usable ? { usable: true, reason: "доступен" } : { usable: false, reason: executor.availability.reason ?? "недоступен" };
}

function executorHint(executor: ExecutorStatus, usable: boolean): string {
  if (!usable) {
    const retryAt = (executor.availability as { retryAt?: string }).retryAt;
    if (!retryAt) return "";
    const at = new Date(retryAt);
    if (Number.isNaN(at.getTime())) return "";
    const sameDay = at.toDateString() === new Date().toDateString();
    return ` до ${at.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}${sameDay ? "" : ` ${at.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" })}`}`;
  }
  return "";
}

const WINDOW_SHORT: Record<string, string> = { five_hour: "5ч", week: "нед", plan: "" };
type GaugeWindows = ReturnType<typeof gaugeWindows>;

function QuotaGauge({ windows, simulated }: { windows: GaugeWindows; simulated?: boolean }) {
  if (simulated) return <span className="quotaUnknown">симуляция</span>;
  if (!windows.length) return <span className="quotaUnknown" title="Нет актуальных данных о квоте">?</span>;
  return <span className="quotaGauge"><span className="quotaRows">
    {windows.map(window => <span key={window.id} className="quotaRow">
      {WINDOW_SHORT[window.id] !== "" ? <span className="quotaLabel">{WINDOW_SHORT[window.id] ?? window.label}</span> : null}
      {window.left == null ? <span className="quotaQ" aria-label="Нет актуальных данных">?</span> :
        <span className="quotaTrack" role="meter" aria-label={`Остаток · ${window.label}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={window.left}>
          <span className={`quotaFill ${window.left > 50 ? "ok" : window.left > 20 ? "mid" : "low"}`} style={{ width: `${window.left}%` }} />
        </span>}
    </span>)}</span>
  </span>;
}

function executorTitle(executor: ExecutorStatus, reason: string, windows: GaugeWindows): string {
  const quota = executor.ledger.quota;
  const when = (iso?: string) => iso ? new Date(iso).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "?";
  const lines = [`${executor.label}: ${reason}`];
  if (quota.simulated) lines.push("Симуляция квоты.");
  else if (!windows.length) lines.push("Нет актуальных данных о квоте.");
  for (const window of windows) {
    const name = window.id === "five_hour" ? "5-часовое окно" : window.id === "week" ? "Неделя" : "Квота";
    if (window.left == null) {
      lines.push(`${name}: ${window.resetSince ? `сброс уже прошёл (${when(window.resetsAt)}), ` : ""}нет актуальных данных`);
    } else {
      lines.push(`${name}: осталось ${window.left}%${window.resetsAt ? `, сброс ${when(window.resetsAt)}` : ""} · данные от ${when(window.observedAt)}`);
    }
  }
  if (quota.source) lines.push(`Источник: ${quota.source}`);
  return lines.join("\n");
}

function loadLabel(reasons: string[]): string {
  const cpu = reasons.join(" ").match(/(\d+)%/);
  return cpu ? `нагрузка ${cpu[1]}%` : "нагрузка высокая";
}

function gb(mib: number) { return (mib / 1024).toFixed(1); }

export function AgentOpsCard({ apiBase }: { apiBase: string }) {
  const { status, error, loading } = useAgentOpsStatus(apiBase);
  return <div className="appCard cyan opsDispatcherCard"><button className="cardMain" title="Открыть диспетчер задач агентов" onClick={() => { location.href = "/agent-ops"; }}>
    <span className="cardGlow" /><span className="appIcon"><ListChecks /></span>
    <span className="appCopy"><strong>Диспетчер задач агентов</strong><small>Очередь и лимиты подписок</small></span>
  </button>
    {status?.automationPolicy ? <AutomationPolicyPanel compact apiBase={apiBase} owner={status.identity?.kind === "owner"} initialPolicy={status.automationPolicy} /> : <p className="opsQuotaSave">{error ? "Лимиты недоступны" : "Лимиты загружаются…"}</p>}
    {status?.judge ? <JudgePanel apiBase={apiBase} owner={status.identity?.kind === "owner"} initial={status.judge} /> : null}
    {status?.autoIntegration ? <AutoIntegrationSwitch apiBase={apiBase} owner={status.identity?.kind === "owner"} view={status.autoIntegration} /> : null}
    <button type="button" className="cardFooter opsCardDetails" title="Открыть диспетчер задач агентов" onClick={() => { location.href = "/agent-ops"; }}><span className={status ? "status on" : "status"}>{status ? `${status.queue.active} незавершённых` : loading ? "Диспетчер загружается" : error ? "недоступен" : "подключается"}</span><ArrowUpRight /></button>
  </div>;
}

export function DesktopMemoryCard({ apiBase }: { apiBase: string }) {
  const { status, error } = useAgentOpsStatus(apiBase);
  const resources = !error ? status?.resources : undefined;
  const ram = memoryPercent(resources?.memory) != null ? resources?.memory : undefined;
  const gpu = memoryPercent(resources?.gpu) != null ? resources?.gpu : undefined;
  return <div className="appCard cyan"><button type="button" className="cardMain" onClick={() => { location.href = "/desktop-memory"; }}>
    <span className="cardGlow" /><span className="appIcon"><MemoryStick /></span>
    <span className="appCopy"><strong>Память компьютера</strong><small>RAM / VRAM · процессы и профили освобождения</small></span>
    <span className="cardFooter"><span className={ram ? "status on" : "status"}>{ram ? `RAM ${gb(ram.usedMiB)}/${gb(ram.totalMiB)} ГБ${gpu ? ` · VRAM ${gb(gpu.usedMiB)}/${gb(gpu.totalMiB)} ГБ` : ""}` : error ? "Недоступна" : status ? "Нет данных" : "Загрузка…"}</span><ArrowUpRight /></span>
  </button></div>;
}

function leaseDescription(lease: Lease, tasks: TaskSummary[]) {
  const task = tasks.find(t => t.id === (lease.taskId ?? lease.holder));
  return [lease.agentId || "Источник не установлен", task?.title ?? lease.purpose, task?.title && lease.purpose !== task.title ? lease.purpose : "", lease.modelId ?? lease.runtimeId].filter(Boolean).join(" · ");
}
function LeaseDetails({ lease, tasks }: { lease: Lease; tasks: TaskSummary[] }) {
  return <div className="secretaryContext" style={{margin:"6px 0"}}>
    <strong>{leaseDescription(lease,tasks)}</strong>
    <div>Резерв: RAM {gb(lease.ramMiB ?? 0)} ГиБ · VRAM {gb(lease.vramMiB)} ГиБ{lease.residentVramMiB ? " + "+gb(lease.residentVramMiB)+" ГиБ уже загружено" : ""} · CPU {lease.cpuSlots ?? "?"} слот(а){lease.diskHeavy ? " · интенсивная работа с диском" : ""}</div>
    <small>{lease.taskId ?? lease.holder ?? "Задача не указана"}{lease.grantedAt ? " · с "+new Date(lease.grantedAt).toLocaleTimeString("ru-RU") : ""}{lease.state !== "active" ? " · требует сверки" : ""} · оценка резерва, не замер процесса</small>
  </div>;
}
function ResourceUsagePanel({apiBase,status}: {apiBase:string;status:AgentOpsStatus}) {
  const [runtime,setRuntime]=useState<{rows:RuntimeOccupancy[];at:string}>();
  const [error,setError]=useState("");
  usePanelPolling(async signal=>{
      try {
        const r=await fetch(apiBase+"/api/system/local-runtimes",{signal:AbortSignal.any([signal,AbortSignal.timeout(12000)])});
        if(!r.ok)throw Error("HTTP "+r.status);
        const j=await r.json() as {runtimes:RuntimeOccupancy[];capturedAt:string};
        if(!Array.isArray(j.runtimes))throw Error("Нет списка рантаймов");
        if(!signal.aborted){setRuntime({rows:j.runtimes,at:j.capturedAt});setError("");}
      }catch(e){if(!signal.aborted)setError(humanError(e));throw e;}
  },15_000,status.identity?.kind === "owner");
  if(status.identity?.kind !== "owner")return null;
  const resident=runtime?.rows.filter(r=>r.resourceClaim!=="none")??[];
  const latest=status.resourceEvents??[];
  return <details className="opsTask" style={{margin:"12px 0",padding:14}}>
    <summary style={{cursor:"pointer"}}><strong>Кто и зачем занял ресурсы</strong> <small style={{opacity:.8}}> · активных резервов: {status.leases.length} · рантаймы: {runtime && !error ? resident.length : "?"} · событий: {latest.length}</small></summary>
    <p className="secretaryContext">Активные резервы диспетчера. Это заявки на ресурсы, а не точное потребление каждого процесса.</p>
    {status.leases.length ? status.leases.map(lease=><LeaseDetails key={lease.id} lease={lease} tasks={status.tasks}/>) : <p>Активных резервов нет.</p>}
    <h4>Загруженные рантаймы</h4>
    {error?<p role="status">Не удалось обновить рантаймы: {error}. Последние данные могут быть устаревшими.</p>:null}
    {!runtime?<p>Нет свежего снимка рантаймов.</p>:<><small>Снимок: {new Date(runtime.at).toLocaleTimeString("ru-RU")}</small>{resident.length ? resident.map(r=>{
      const leases=status.leases.filter(l=>l.runtimeId===r.id);
      return <div className="secretaryContext" key={r.id}><strong>{r.label}</strong> · {r.resourceClaim==="unknown"?"занятость не установлена":r.resourceClaim==="resident"?"модель в памяти": "рантайм сообщает об активности"}{r.residentModelIds?.length ? " · "+r.residentModelIds.join(", ") : ""}
      <div>{leases.length ? leases.map(l=>leaseDescription(l,status.tasks)).join("; ") : "Связанного активного резерва нет; кто запустил и выполняется ли внешний запрос, не установлено."}</div>
      {r.residentVramMiB? <small>VRAM по данным рантайма: {Object.entries(r.residentVramMiB).map(([m,v])=>m+" "+gb(v)+" ГиБ").join("; ")}</small>:null}
      {r.detail?<div><small>{r.detail}</small></div>:null}</div>;
    }):<p>Рантаймы не заявляют занятых ресурсов.</p>}</>}
    <h4>Недавние события резервирования</h4><small>Последние события с запуска сервера, включая короткие задачи. Это не постоянный архив.</small>
    {latest.length?latest.slice(0,20).map((e,i)=><div className="secretaryContext" key={e.lease.id+e.kind+i}><small>{new Date(e.at).toLocaleTimeString("ru-RU")} · {e.kind==="acquired"?"Получен резерв":"Резерв освобождён"}</small><LeaseDetails lease={e.lease} tasks={status.tasks}/></div>):<p>Событий пока нет.</p>}
    <p className="secretaryContext">Внешние процессы смотри в таблице ниже: без подтверждённой связи с задачей их владельца или цель не угадываем.</p>
  </details>;
}

export function DesktopMemoryPage({ apiBase }: { apiBase: string }) {
  const { status, error } = useAgentOpsStatus(apiBase);
  return <main className="launcherPage"><header className="hero"><a className="secretaryButton" href="/#system"><ArrowLeft /> Мастерская · Система</a><AgentOpsStatusBar apiBase={apiBase} /></header>
    <div className="opsWorkspace">
      <header className="secretaryHeader"><div><h2>Память компьютера</h2><p>Использование RAM и VRAM, процессы и профили освобождения памяти.</p></div></header>
      {status ? <ResourceUsagePanel apiBase={apiBase} status={status}/> : null}
      {status ? <DesktopMemoryPanel owner={status.identity?.kind === "owner"} request={(path, init) => call(apiBase, path, init)} onChanged={changed} /> : <p role="status">{error || "Загрузка…"}</p>}
    </div>
  </main>;
}

export function AgentOpsPage({ apiBase }: { apiBase: string }) {
  return <main className="launcherPage"><header className="hero"><a className="secretaryButton" href="/"><ArrowLeft /> Мастерская</a><AgentOpsStatusBar apiBase={apiBase} /></header><AgentOpsPanel apiBase={apiBase} /></main>;
}

const LOCK_KINDS: Record<string, string> = { workspace: "Папка", file: "Файл", browser: "Профиль браузера", service: "Служба", runtime: "Локальная модель" };
export function LockCard({ lock }: { lock: LockRecord }) {
  const [kind, ...rest] = lock.key.split(":"), when = (at: string) => new Date(at).toLocaleString("ru-RU");
  return <div className="opsLock">
    <p className="secretaryContext"><Lock /> <strong>{LOCK_KINDS[kind!] ?? kind}</strong> {rest.join(":")}{lock.state === "suspect" ? " · ждёт сверки после сбоя" : " · занята"}</p>
    <p className="secretaryContext">Держит: {lock.owner ? <a href={taskUrl(lock.ownerTaskId)}>{lock.owner.title}</a> : lock.ownerTaskId}{lock.owner ? ` · ${STATE_LABELS[lock.owner.state] ?? lock.owner.state}` : ""}</p>
    {lock.reconciliation ? <p className="secretaryContext">Почему не снята: {lock.reconciliation.reason} Проверено {when(lock.reconciliation.checkedAt)}.</p> : null}
    {lock.recovery ? <p className="secretaryContext">Что дальше: {lock.recovery}</p> : null}
    <p className="secretaryContext">{lock.waiting?.length ? <>Ждут её: {lock.waiting.map((task, index) => <span key={task.id}>{index ? ", " : ""}<a href={taskUrl(task.id)}>{task.title}</a></span>)}</> : "Никто её не ждёт."}{lock.acquiredAt ? ` Установлена ${when(lock.acquiredAt)}.` : ""}{lock.heartbeatAt ? ` Последний сигнал ${when(lock.heartbeatAt)}.` : ""}</p>
  </div>;
}

/** Visible in every section: mode, load, queue, locks, subscriptions. */
export function AgentOpsStatusBar({ apiBase, showResources = true, ownerQuestions }: { apiBase: string; showResources?: boolean; ownerQuestions?: number | null }) {
  const { status, error, loading } = useAgentOpsStatus(apiBase);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");
  async function setMode(value: string) {
    setBusy(true); setLocalError("");
    try { await call(apiBase, "/mode", { method: "PUT", body: JSON.stringify({ mode: value === "schedule" ? null : value }) }); changed(); }
    catch (reason) { setLocalError(humanError(reason)); }
    finally { setBusy(false); }
  }
  if (!status) return <div className="opsBar" title={error}>{loading ? "Диспетчер загружается" : error ? "Диспетчер задач недоступен" : "Диспетчер задач…"}</div>;
  const owner = (status as AgentOpsStatus & { identity?: { kind: string } }).identity?.kind === "owner";
  const waiting = (status.queue.counts.queued ?? 0) + (status.queue.counts.waiting_window ?? 0) + (status.queue.counts.waiting_resources ?? 0) + (status.queue.counts.waiting_executor ?? 0);
  const gpu = status.resources?.gpu;
  const ownerWaits = status.tasks.filter(t => t.resourceOrigin === "owner" && ["waiting_resources","waiting_window","waiting_executor"].includes(t.state));
  return <div className={`opsBar mode-${error ? "offline" : status.mode.mode}`} title={localError || error || `${status.mode.reason} · ${status.mode.localTime} МСК`}>
    {!owner ? <button type="button" className="opsLogin" onClick={() => void requestOwnerLogin().catch(reason => setLocalError(humanError(reason)))}>Войти как владелец</button> : null}
    <label className="opsModeSelect">
      <span className="opsDot" />
      <select aria-label="Режим компьютера" value={error ? "offline" : status.mode.source === "manual" ? status.mode.mode : "schedule"} disabled={busy || !owner || Boolean(error)} title={owner ? undefined : "Переключает только владелец: войдите"} onChange={event => void setMode(event.target.value)}>
        {error ? <option value="offline">Нет связи</option> : null}
        <option value="schedule">{status.mode.source === "manual" ? "Автоматически" : status.mode.source === "schedule" ? `Авто: ${MODE_LABELS[status.mode.mode]}` : "Авто: фон (по умолчанию)"}</option>
        {(Object.keys(MODE_LABELS) as Mode[]).map(mode => <option key={mode} value={mode}>{MODE_LABELS[mode]}</option>)}
      </select>
    </label>
    {owner ? <a className="opsMetric" href="/desktop-memory" title="Настройка профилей RAM и VRAM">Память</a> : null}
    {!error && showResources && gpu && memoryPercent(gpu) != null ? <span className="opsMetric" title={validPercent(gpu.utilizationPercent) == null ? "Загрузка GPU неизвестна" : `GPU загрузка ${gpu.utilizationPercent}%`}><Cpu /> VRAM {gb(gpu.usedMiB)}/{gb(gpu.totalMiB)}</span> : null}
    {!error && showResources && status.resources && memoryPercent(status.resources.memory) != null ? <span className="opsMetric">RAM {gb(status.resources.memory.usedMiB)}/{gb(status.resources.memory.totalMiB)}</span> : null}
    {error ? <span className="opsMetric warn">Нет свежих данных</span> : <>
    {owner && status.leases.length ? <a href="/desktop-memory" className="opsMetric" aria-live="polite" title={status.leases.map(l=>leaseDescription(l,status.tasks)).join("\n")}>Ресурсы: {leaseDescription(status.leases[0],status.tasks).slice(0,90)}{status.leases.length>1?" +"+(status.leases.length-1):""}</a> : null}
    <span className="opsMetric" title="Выполняются / ждут"><ListChecks /> {status.queue.counts.running ?? 0} · {waiting}{ownerQuestions !== undefined && <a className="opsAttention" href="#secretary" title="Вопросы Секретаря"> · {ownerQuestions ?? "—"}</a>}</span>
    {ownerWaits.length ? <a href="/agent-ops" className="opsMetric warn" title={ownerWaits.map(t => t.title + ": " + t.reason).join("\n")}>Прямое поручение ждёт: {ownerWaits.length}</a> : null}
    {status.locks.length ? <span className="opsMetric" title={status.locks.map(lock => `${lock.key} → ${lock.ownerTaskId}`).join("\n")}><Lock /> {status.locks.length}</span> : null}
    {status.executors.filter(executor => ["codex_cli", "claude_code"].includes(executor.id)).map(executor => {
      const state = executorUsable(executor);
      const family = executor.id === "codex_cli" ? "codex" : "claude";
      const paused = (status as AgentOpsStatus & { ledgerLimits?: { ownerPaused?: Record<string, { since: string }> } }).ledgerLimits?.ownerPaused?.[family];
      const label = family === "codex" ? "Codex" : "Claude";
      const windows = gaugeWindows(executor.ledger.quota);
      const title = `${executorTitle(executor, state.reason, windows)}\nУправление: Система → Диспетчер задач агентов → Лимиты подписочных агентов.`;
      const content = <>{label} {paused ? "⛔" : state.usable ? null : "⏸"}{paused ? " выкл." : executorHint(executor, state.usable)} <QuotaGauge windows={windows} simulated={executor.ledger.quota.simulated} /></>;
      return <a href="/agent-ops#automation-policy" key={executor.id} className={`opsMetric ${paused ? "paused" : state.usable ? "" : "warn"}`} title={title}>{content}</a>;
    })}
    {status.ownerActivity?.busy ? <span className="opsMetric warn" title={[...status.ownerActivity.reasons, status.mode.mode === "free" ? `Режим «${status.mode.label}» включён, но тяжёлые локальные задачи (GPU) ждут, пока нагрузка спадёт. Облачные Codex/Claude работают.` : "Тяжёлые локальные задачи ждут, пока нагрузка спадёт."].join("\n")}>{status.ownerActivity.confidence === "unknown" ? "нагрузка ?" : status.mode.mode === "free" ? loadLabel(status.ownerActivity.reasons) : "компьютер занят"}</span>
      : status.ownerActivity?.signals.length ? <span className="opsMetric" title={status.ownerActivity.signals.join("\n")}>приложения простаивают</span> : null}
    </>}
  </div>;
}

export function AgentOpsPanel({ apiBase }: { apiBase: string }) {
  const { status, error, loading } = useAgentOpsStatus(apiBase);
  const directTask = new URLSearchParams(location.search).get("task") ?? undefined;
  const [open, setOpen] = useState(directTask);
  const [handoffOpen, setHandoffOpen] = useState<string>();
  const request = useCallback(<T,>(path: string, init?: RequestInit) => call<T>(apiBase, path, init), [apiBase]);
  const [openLog, setOpenLog] = useState<string>();
  const [action, setAction] = useState("");
  const [notice, setNotice] = useState("");
  const [rule, setRule] = useState<ScheduleRule>({ id: "", days: [1, 2, 3, 4, 5], from: "10:00", to: "19:00", mode: "owner_busy", label: "" });

  const { revision, hasToken } = useOwnerSession();
  const taskPath = "/tasks/" + encodeURIComponent(open ?? "");
  const activeTask = status?.tasks.find(task => task.id === open);
  const detailSource = useWorkshopResource(apiBase + taskPath + "@" + revision,
    signal => call<TaskDetail>(apiBase, taskPath, { signal }),
    { enabled: Boolean(hasToken && open), interval: activeTask?.state === "running" ? 4000 : 30_000, changeEvent: "snarkroute:agent-ops-changed" });
  const detail = detailSource.value;
  const logPath = taskPath + "/log";
  const logSource = useWorkshopResource(apiBase + logPath + "@" + revision,
    signal => call<{ log: string }>(apiBase, logPath, { signal }),
    { enabled: Boolean(hasToken && open && openLog === open), interval: activeTask?.state === "running" ? 4000 : 60_000 });

  async function act(key: string, run: () => Promise<unknown>, done?: string) {
    setAction(key); setNotice("");
    try { await run(); if (done) setNotice(done); changed(); }
    catch (reason) { setNotice(humanError(reason)); }
    finally { setAction(""); }
  }
  const setManual = (mode: Mode | null, minutes?: number) => act(`mode:${mode}`, () => call(apiBase, "/mode", { method: "PUT", body: JSON.stringify({ mode, minutes }) }));
  const saveSchedule = (rules: ScheduleRule[]) => act("schedule", () => call(apiBase, "/schedule", { method: "PUT", body: JSON.stringify({ rules }) }), "Расписание сохранено.");

  if (!status) return <div className="opsWorkspace"><p className="secretarySummary">{loading ? <><LoaderCircle className="spin" /> Диспетчер загружается…</> : error ? `Диспетчер задач недоступен: ${error}` : <><LoaderCircle className="spin" /> Загружаю диспетчер задач…</>}</p></div>;
  const active = status.tasks.filter(task => !TERMINAL.has(task.state)).sort((a,b) => Number(b.resourceOrigin === "owner") - Number(a.resourceOrigin === "owner"));
  const finished = status.tasks.filter(task => TERMINAL.has(task.state) && !task.archivedAt);
  const archived = status.tasks.filter(task => TERMINAL.has(task.state) && task.archivedAt);

  const taskRow = (task: TaskSummary) => <article key={task.id} className={`opsTask state-${task.state}`}>
    <div className="opsTaskHead">
      <strong>{task.title}{task.resourceOrigin === "owner" ? " · Прямое поручение" : ""}</strong>
      <span className="opsState">{task.handoff?.manual ? task.handoff.status.label : STATE_LABELS[task.state] ?? task.state}</span>
    </div>
    {task.clientBound ? <p className="secretaryContext">Продолжение только в исходном чате.</p> : null}
    <p className="opsReason">{task.handoff?.status.code === "sending" ? "Исполнитель ещё не подтвердил приём." : task.reason}</p>
    <ProgressNote task={task} />
    {task.lastDecision ? <p className="secretaryContext"><strong>Приёмщик: {DECISIONS[task.lastDecision.decision] ?? task.lastDecision.decision}</strong> · попытка {task.lastDecision.attempt} · {task.lastDecision.criteria.filter(c => c.status === "confirmed").length}/{task.criteria?.length ?? task.lastDecision.criteria.length} критериев подтверждено</p> : null}
    {task.nextStep ? <p className="secretaryContext">Следующий шаг: {task.nextStep}</p> : null}
    <p className="secretaryContext">{task.taskBudget ? `Попыток исполнения: ${task.taskBudget.attemptsUsed}/${task.taskBudget.attemptsLimit} · подписочные запуски: ${task.taskBudget.subscriptionRunsUsed}/${task.taskBudget.subscriptionRunsLimit} · время: ${task.taskBudget.wallMinutesUsed}/${task.taskBudget.wallMinutesLimit} мин · расходы API: ${task.taskBudget.providerCost}` : `Попыток: ${task.attempts}`}{task.nextAttemptAt && !TERMINAL.has(task.state) ? ` · повтор не раньше ${new Date(task.nextAttemptAt).toLocaleTimeString("ru-RU")}` : ""}</p>
    <div className="secretaryMeta"><span>{task.id} · {task.agentId}{task.executor ? ` → ${task.executor === "chatgpt_interactive" ? "ChatGPT: интерактивное поручение" : task.executor === "chatgpt_shift" ? "ChatGPT: фоновая смена" : task.executor}` : ""}{task.depth > 1 ? ` · глубина ${task.depth}` : ""}</span><span>Обновлено {new Date(task.updatedAt).toLocaleString("ru-RU")}</span></div>
    {task.actualModel ? <p className="secretaryContext">Фактическая модель: {task.actualProvider ? `${task.actualProvider} · ` : ""}{task.actualModel}{task.launchMethod ? ` · ${task.launchMethod}` : ""}</p> : null}
    {task.routing ? <details className="opsRouting"><summary>Выбор исполнителя · {new Date(task.routing.checkedAt).toLocaleTimeString("ru-RU")}</summary>
      <p>Предпочтение: {task.routing.preference === "local" ? "локально" : "подписка"}{task.routing.resourceReason ? ` · ${task.routing.resourceReason}` : ""}</p>
      <ul>{task.routing.candidates.map(candidate => <li key={candidate.executorId}>{candidate.label}{candidate.model ? ` · ${candidate.model}` : ""}{candidate.runtimeId ? ` · ${candidate.runtimeId}` : ""}: {candidate.suitable ? candidate.available ? "доступен" : "ожидает" : "не подходит"} — {[...candidate.reasons, candidate.availabilityReason].filter(Boolean).join("; ")}</li>)}</ul>
    </details> : null}
    <div className="opsActions">
      {status.identity?.kind === "owner" && !TERMINAL.has(task.state) && task.resourceOrigin !== "owner" ? <button type="button" className="secretaryButton" disabled={Boolean(action)} onClick={() => void act("owner-priority:" + task.id, () => call(apiBase, "/tasks/" + task.id + "/owner-priority", { method: "POST", body: "{}" }))}>Приоритет владельца</button> : null}
      <button type="button" className="secretaryButton" onClick={() => setOpen(open === task.id ? undefined : task.id)}><FileText /> {open === task.id ? "Скрыть" : "Результат и журнал"}</button>
      {!task.clientBound && (!["verified", "cancelled"].includes(task.state) || task.handoff?.manual) ? <button type="button" className={`secretaryButton ${task.handoff?.manual && task.state === "paused" ? "primary" : ""}`} aria-expanded={handoffOpen === task.id} onClick={() => setHandoffOpen(handoffOpen === task.id ? undefined : task.id)}><ArrowUpRight /> {handoffOpen === task.id ? "Скрыть передачу" : "Передать исполнителю"}</button> : null}
      {status.identity?.kind === "owner" && TERMINAL.has(task.state) ? <button type="button" className="secretaryButton" disabled={Boolean(action)}
        onClick={() => void act("archive:" + task.id, () => call(apiBase, "/tasks/" + encodeURIComponent(task.id) + "/archive", { method: "PUT", body: JSON.stringify({ archived: !task.archivedAt }) }))}>
        {task.archivedAt ? "Вернуть из архива" : "Архивировать"}</button> : null}
      {!TERMINAL.has(task.state) ? <button type="button" className="secretaryButton" disabled={action === `cancel:${task.id}`} onClick={() => void act(`cancel:${task.id}`, () => call(apiBase, `/tasks/${task.id}/cancel`, { method: "POST", body: "{}" }))}><Ban /> Отменить</button> : null}
      {!TERMINAL.has(task.state) ? <button type="button" className="secretaryButton" disabled={Boolean(action)} onClick={() => void act(`pause:${task.id}`, () => call(apiBase, `/tasks/${task.id}/${task.state === "paused" ? "resume" : "pause"}`, { method: "POST", body: "{}" }))}>{task.state === "paused" ? "Возобновить" : "Приостановить"}</button> : null}
      {status.identity?.kind === "owner" && task.state === "paused" ? <button type="button" className="secretaryButton" disabled={Boolean(action)} title="Поручение отменится и уйдёт в архив. История сохранится, продолжить его будет нельзя."
        onClick={() => void act("obsolete:" + task.id, () => call(apiBase, "/tasks/" + encodeURIComponent(task.id) + "/close-obsolete", { method: "POST", body: "{}" }))}>Больше не нужно</button> : null}
      {["blocked", "unknown_outcome"].includes(task.state) ? <>
        {task.state!=="blocked"||!task.taskBudget||task.taskBudget.attemptsUsed<task.taskBudget.attemptsLimit?<button type="button" className="secretaryButton" onClick={() => void act(`resolve:${task.id}`, () => call(apiBase, `/tasks/${task.id}/resolve`, { method: "POST", body: JSON.stringify({ action: "continue" }) }))}>Продолжить с текущего состояния</button>:null}
        <button type="button" className="secretaryButton" onClick={() => void act(`resolve:${task.id}`, () => call(apiBase, `/tasks/${task.id}/resolve`, { method: "POST", body: JSON.stringify({ action: "mark_failed" }) }))}>Отметить ошибкой</button>
      </> : null}
      {["awaiting_verification", "unknown_outcome"].includes(task.state) ? <button type="button" className="secretaryButton" onClick={() => void act(`resolve:${task.id}`, () => call(apiBase, `/tasks/${task.id}/resolve`, { method: "POST", body: JSON.stringify({ action: "mark_verified", note: "проверено владельцем в Мастерской" }) }))}>Я проверил: принять</button> : null}
    </div>
    {handoffOpen === task.id ? <AdvancedDispatchPanel taskId={task.id} request={request} owner={status.identity?.kind === "owner"} onChanged={changed} onQueued={text => { setHandoffOpen(undefined); setNotice(text); }} /> : null}
    <AdditionalAttemptControl apiBase={apiBase} task={task} onDone={changed} />
    {open === task.id && hasToken ? <WorkshopDataNotice data={detailSource} /> : null}
    {open === task.id && detail?.task.id === task.id ? <div className="opsDetail">
      <TaskLinks relations={detail.relations} labels={STATE_LABELS} />
      <TaskTree apiBase={apiBase} taskId={task.id} running={task.state === "running"} />
      {status.identity?.kind === "owner" ? <><TaskClarifyControl apiBase={apiBase} task={task} onDone={changed} /><TaskBudgetEditor apiBase={apiBase} task={task} onDone={changed} /><TaskReworkControl apiBase={apiBase} task={task} reviewId={(detail.task.reviews?.at(-1) as { id?: string } | undefined)?.id} onDone={changed} /></> : null}
      {detail.task.contract ? <>
        <p className="secretaryContext"><strong>Ожидаемый результат:</strong> {detail.task.contract.expectedResult} · версия {detail.task.contract.revision}</p>
        <ul className="opsChecks">{detail.task.contract.criteria.map(criterion => { const verdict = detail.task.reviews?.at(-1)?.criteria.find(v => v.criterionId === criterion.id); return <li key={criterion.id} className={verdict?.status === "confirmed" ? "ok" : "bad"}>
          <strong>{criterion.id}: {criterion.description}</strong> ({criterion.required === false ? "необязательный" : "обязательный"}) — {verdict ? VERDICTS[verdict.status] : "ожидает проверки"}
          <p>{verdict?.reason ?? criterion.unverifiableReason ?? `Способ проверки: ${criterion.review}`}</p>
        </li>; })}</ul>
      </> : null}
      {detail.task.evidence?.length ? <details><summary>Независимые доказательства ({detail.task.evidence.length})</summary>{detail.task.evidence.map(item => <div key={item.id} className="secretaryContext">
        <strong>{item.ok ? "✓" : "✗"} {item.criterionId} · попытка {item.attempt}</strong> · {new Date(item.observedAt).toLocaleString("ru-RU")}<p>Источник: {item.source}</p><p>{item.detail}</p>
        {item.content ? <pre className="opsLog">{item.content}</pre> : null}<small>SHA-256: {item.digest}</small>
      </div>)}</details> : null}
      {detail.task.reviews?.length ? <details><summary>Решения Приёмщика ({detail.task.reviews.length})</summary><ol className="opsEvents">{detail.task.reviews.map((review, i) => <li key={i}>{new Date(review.at).toLocaleString("ru-RU")} · попытка {review.attempt} · <strong>{DECISIONS[review.decision]}</strong><p>{review.reason}</p><p>{review.nextStep}</p>{review.reviewer ? <small>{review.reviewer.level} · {review.reviewer.executor} · {review.reviewer.model}</small> : null}</li>)}</ol></details> : null}
      {detail.task.effects?.length ? <details><summary>Внешние действия</summary>{detail.task.effects.map(effect => <p className="secretaryContext" key={effect.key}>{effect.key}: {effect.state} · {effect.detail}</p>)}</details> : null}
      {detail.task.reviewRuns?.length ? <details><summary>Запуски проверяющей модели ({detail.task.reviewRuns.length})</summary>{detail.task.reviewRuns.map((run, i) => <p className="secretaryContext" key={i}>{run.level} · {run.executor} · {run.model ?? "модель не сообщена"} · {run.outcome ?? "выполняется"} {run.error}</p>)}</details> : null}
      {detail.task.result ? <>
        <p className="secretaryContext"><strong>Итог исполнителя:</strong> {detail.task.result.summary || "—"}</p>
        {detail.task.result.checks.length ? <ul className="opsChecks">{detail.task.result.checks.map((check, index) => <li key={index} className={check.ok ? "ok" : "bad"}>{check.ok ? "✓" : "✗"} {check.check.command ?? check.check.path ?? check.check.type}: {check.detail.split("\n").slice(0, 3).join(" ")}</li>)}</ul> : null}
        {detail.task.result.changedFiles.length ? <p className="secretaryContext">Изменены: {detail.task.result.changedFiles.slice(0, 30).join(", ")}</p> : null}
        {task.state === "verified" && status.identity?.kind === "owner" ? <>{detail.task.result.changedFiles.length ? <><ResultMedia apiBase={apiBase} taskId={task.id} names={detail.task.result.changedFiles} /><ResultFiles apiBase={apiBase} taskId={task.id} names={detail.task.result.changedFiles} /></> : null}{task.workdir ? <OpenFolder apiBase={apiBase} taskId={task.id} /> : null}</> : null}
        {detail.task.result.branch ? <p className="secretaryContext">Ветка: {detail.task.result.branch}</p> : null}
      </> : null}
      {detail.eventIssues ? <p className="errorBanner" role="status">
        {detail.eventIssues.unreadable ? "Журнал событий задачи недоступен." :
          `Журнал событий неполный. Пропущено повреждённых строк — ${detail.eventIssues.invalid}.`}
      </p> : null}
      <details><summary><ScrollText /> События ({detail.events.length > 40 ? `последние 40 из ${detail.events.length}` : detail.events.length})</summary><ol className="opsEvents">{detail.events.slice(-40).map((event, index) => <li key={index}><time>{new Date(event.at).toLocaleTimeString("ru-RU")}</time> {event.message}</li>)}</ol></details>
      <details onToggle={event => setOpenLog(event.currentTarget.open ? task.id : undefined)}>
        <summary><ScrollText /> Журнал исполнителя</summary>
        <WorkshopDataNotice data={logSource} />
        {logSource.value ? <pre className="opsLog">{logSource.value.log || (logSource.state === "ready" ? "пусто" : "")}</pre> : null}
      </details>
    </div> : null}
  </article>;

  return <div className="opsWorkspace">
    <header className="secretaryHeader">
      <div><h2>Диспетчер задач агентов</h2><p>Поручения, которые агенты передают Codex, Claude Code и локальным моделям. Ресурсы выдаются только в разрешённом режиме; результат принимается по проверкам, а не по словам исполнителя.</p></div>
      <div className="opsModeButtons" role="group" aria-label="Режим компьютера">
        {(Object.keys(MODE_LABELS) as Mode[]).map(mode => <button type="button" key={mode} className={`secretaryButton ${status.mode.mode === mode ? "primary" : ""}`} disabled={Boolean(action)} onClick={() => void setManual(mode)}>{MODE_LABELS[mode]}</button>)}
        <button type="button" className="secretaryButton" disabled={status.mode.source !== "manual" || Boolean(action)} onClick={() => void setManual(null)}><CalendarClock /> По расписанию</button>
      </div>
    </header>
    <p className="secretarySummary">Сейчас: <strong className="opsModeNow">{status.mode.label}</strong> · {status.mode.reason} · {status.mode.localTime} МСК
      {status.mode.source === "manual" && status.manual ? <> · <button type="button" className="secretaryButton" onClick={() => void setManual(status.manual!.mode, 60)}>на 1 час</button><button type="button" className="secretaryButton" onClick={() => void setManual(status.manual!.mode, 240)}>на 4 часа</button></> : null}</p>
    {notice ? <div className="errorBanner" role="status">{notice}</div> : null}
    {open && !activeTask ? (detail?.summary ? taskRow(detail.summary) : <WorkshopDataNotice data={hasToken ? detailSource : { state: "unauthorized" }} />) : null}

    <AutomationPolicyPanel apiBase={apiBase} owner={status.identity?.kind === "owner"} initialPolicy={status.automationPolicy} />
    {status.judge ? <JudgePanel apiBase={apiBase} owner={status.identity?.kind === "owner"} initial={status.judge} /> : null}
    {status.autoIntegration ? <AutoIntegrationSwitch apiBase={apiBase} owner={status.identity?.kind === "owner"} view={status.autoIntegration} /> : null}
    <section className="opsColumns">
      <div className="opsColumn">
        <h3>Активные ({active.length})</h3>
        {!active.length ? <div className="secretaryEmpty">Активных поручений нет.</div> : active.map(taskRow)}
        <details className="secretaryArchive" open={finished.some(task => task.id === open) || undefined}><summary>Завершённые ({finished.length})</summary><div className="secretaryArchiveList">{finished.map(taskRow)}</div></details>
        {archived.length ? <details className="secretaryArchive" open={archived.some(task => task.id === open) || undefined}><summary>Последние архивные ({archived.length})</summary><div className="secretaryArchiveList">{archived.map(taskRow)}</div></details> : null}
      </div>
      <div className="opsColumn">
        <h3>Продвинутые исполнители</h3>
        <p className="secretaryContext">Список для ручной передачи из карточки задачи (D-28). Полосы — остаток квоты подписки: верхняя — 5 часов, нижняя — неделя.</p>
        <AdvancedExecutorsSettings request={request} owner={status.identity?.kind === "owner"} />
        <h3>Исполнители</h3>
        {status.executors.map(executor => <div key={executor.id} className="opsExecutor">
          <strong>{executor.label}</strong>
          <span className={executorUsable(executor).usable ? "ok" : "bad"}>{executorUsable(executor).reason}</span>
          <small>установлен: {executor.probe ? (executor.probe.installed ? "да" : "нет") : "?"} · вход: {executor.probe?.authenticated === null ? "не нужен" : executor.probe?.authenticated ? "да" : "нет"} · квота: {executor.ledger.quota.state}
            {executor.ledger.quota.usedPercent !== undefined ? ` ${executor.ledger.quota.usedPercent}%` : ""}{executor.ledger.quota.simulated ? " (симуляция)" : ""}{executor.ledger.quota.source ? ` · ${executor.ledger.quota.source}` : ""}
            {executor.ledger.lastVerifiedAt ? ` · проверен ${new Date(executor.ledger.lastVerifiedAt).toLocaleString("ru-RU")}` : " · проверенных запусков нет"}</small>
          {executor.coverage && executor.tier === "subscription" ? <small className="opsCoverage">
            Через SnarkRoute сегодня: поручений {executor.coverage.measuredBySnarkRoute.delegatedRuns}, чатов {executor.coverage.measuredBySnarkRoute.chatTurns}, токенов {executor.coverage.measuredBySnarkRoute.inputTokens + executor.coverage.measuredBySnarkRoute.outputTokens}.
            {" "}Провайдер: {executor.coverage.providerReport ? `${executor.coverage.providerReport.usedPercent ?? "?"}% окна тарифа${executor.coverage.providerReport.stale ? " (устарело)" : ""}, ${executor.coverage.providerReport.observedAt ? new Date(executor.coverage.providerReport.observedAt).toLocaleString("ru-RU") : ""}` : "отчёта нет"}.
            {" "}Вне SnarkRoute: не наблюдается. Наши пределы: {executor.coverage.ourLimits.concurrent} одновременно, общий {executor.coverage.ourLimits.sharedSubscriptionConcurrent}{executor.coverage.ourLimits.dailyRuns != null ? `, ${executor.coverage.ourLimits.dailyRuns} в день` : ""}.
          </small> : null}
        </div>)}
        <h3>Занятость компьютера</h3>
        {status.ownerActivity ? <>
          <p className={`secretaryContext ${status.ownerActivity.busy ? "opsBusy" : ""}`}>{status.ownerActivity.busy ? (status.ownerActivity.confidence === "unknown" ? "Нагрузку определить нельзя — тяжёлая фоновая работа ждёт (кроме окна «Компьютер свободен»)." : "Занят: тяжёлая фоновая работа ждёт.") : "Свободен по измерениям."}
            {status.ownerActivity.sampledAt ? ` Замер ${new Date(status.ownerActivity.sampledAt).toLocaleTimeString("ru-RU")}.` : ""}</p>
          {[...status.ownerActivity.reasons, ...status.ownerActivity.signals].map((line, index) => <p key={index} className="secretaryContext">· {line}</p>)}
        </> : null}
        <h3>Резервы и блокировки</h3>
        {!status.leases.length && !status.locks.length ? <p className="secretaryContext">Нет активных резервов ресурсов и блокировок.</p> : null}
        {status.leases.map(lease => <LeaseDetails key={lease.id} lease={lease} tasks={status.tasks}/>)}
        {status.locks.map(lock => <LockCard key={lock.key} lock={lock} />)}
        {status.identity?.kind === "owner" && status.locks.some(lock => lock.state === "suspect") ? <button type="button" className="secretaryButton" disabled={Boolean(action)} onClick={() => void act("locks:recheck", () => call(apiBase, "/locks/recheck", { method: "POST", body: "{}" }))}>Проверить блокировки сейчас</button> : null}

        <h3>Расписание (Europe/Moscow)</h3>
        <p className="secretaryContext">Ручной режим важнее расписания. Без подходящего окна действует «Можно работать в фоне».</p>
        {status.schedule.map(item => <div key={item.id} className="opsRule"><span>{item.days.map(day => DAYS[day - 1]).join(",")} {item.from}–{item.to} → {MODE_LABELS[item.mode]}{item.label ? ` · ${item.label}` : ""}</span>
          <button type="button" className="secretaryButton" aria-label="Удалить правило" onClick={() => void saveSchedule(status.schedule.filter(existing => existing.id !== item.id))}><Trash2 /></button></div>)}
        <form className="opsRuleForm" onSubmit={event => { event.preventDefault(); void saveSchedule([...status.schedule, { ...rule, id: `rule-${Date.now()}`, label: rule.label?.trim() || undefined }]); }}>
          <div className="opsDays">{DAYS.map((day, index) => <label key={day}><input type="checkbox" checked={rule.days.includes(index + 1)} onChange={event => setRule(current => ({ ...current, days: event.target.checked ? [...current.days, index + 1].sort() : current.days.filter(value => value !== index + 1) }))} />{day}</label>)}</div>
          <input type="time" value={rule.from} onChange={event => setRule(current => ({ ...current, from: event.target.value }))} aria-label="С" />
          <input type="time" value={rule.to} onChange={event => setRule(current => ({ ...current, to: event.target.value }))} aria-label="До" />
          <select value={rule.mode} onChange={event => setRule(current => ({ ...current, mode: event.target.value as Mode }))} aria-label="Режим">{(Object.keys(MODE_LABELS) as Mode[]).map(mode => <option key={mode} value={mode}>{MODE_LABELS[mode]}</option>)}</select>
          <input type="text" placeholder="подпись" value={rule.label} maxLength={80} onChange={event => setRule(current => ({ ...current, label: event.target.value }))} />
          <button type="submit" className="secretaryButton" disabled={!rule.days.length || action === "schedule"}><Plus /> Добавить окно</button>
        </form>
      </div>
    </section>
  </div>;
}
