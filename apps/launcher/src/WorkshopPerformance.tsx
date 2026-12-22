import { useState } from "react";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import { useWorkshopResource } from "./workshopActivity";
import { humanError } from "./workshopResource";

type Period = "day" | "week" | "month";
type Stats = {
  tasks: number; verified: number; failed: number; attempts: number; retries: number; acceptanceReturns: number;
  successRate?: number; firstAttemptSuccessRate?: number; averageWorkMinutes?: number; averageResourceWaitMinutes?: number;
  averageQuotaWaitMinutes?: number; averageOwnerWaitMinutes?: number; acceptedCostUsd?: number; ownerInterventions: number;
  observedAutomaticRecoveries: number; repeatedFailures: number;
  workSamples?: number; firstAttemptSamples?: number; resourceWaitSamples?: number;
  quotaWaitSamples?: number; ownerWaitSamples?: number; acceptedCostSamples?: number; acceptedUnpaid?: number; recoveredTasks?: number;
};
const failureCauseLabels = [
  ["executor", "Исполнитель"],
  ["routing", "Маршрутизация"],
  ["quota", "Исчерпание квоты"],
  ["resources", "Нехватка ресурсов"],
  ["authorization", "Авторизация"],
  ["timeout", "Таймаут"],
  ["service_unavailable", "Недоступность сервиса или модели"],
  ["input", "Входные данные"],
  ["verification", "Проверка результата"],
  ["infrastructure", "Инфраструктура"],
  ["budget", "Исчерпание бюджета"],
  ["dependency", "Не принят предыдущий этап"],
  ["turn_limit", "Исполнитель упёрся в лимит шагов"],
  ["no_attempt", "Нет попытки"],
  ["unknown", "Причина не установлена"],
] as const;

type FailureHistory = {
  totalFailures: number; testFailures: number; undatedFailures: number; failuresWithRetries: number; retries: number;
  byCause: Partial<Record<(typeof failureCauseLabels)[number][0], number>>;
};

type Group = { key?: string; stats: Stats };
type Report = {
  coverage?: { damagedJournals: number; projectsUnavailable: boolean; incompleteQueue: boolean };
  period: Period; from: string; to: string; overall: Stats; undatedTasks: number; testTasks: number; cancelledTasks: number;
  byExecutor: Group[]; byModel: Group[]; byKind: Group[]; byProject: Group[]; failureHistory?: FailureHistory;
  oldTests?: number; recurring?: Array<{ cause: string; sample: string; attempts: number; tasks: number; firstAt: string; lastAt: string }>;
};

const counters: Array<[keyof Stats, string]> = [
  ["successRate", "Доля принятых, %"], ["firstAttemptSuccessRate", "Приняты с первой попытки, %"], ["tasks", "Поручения"], ["verified", "Приняты"], ["failed", "Завершены с ошибкой"], ["attempts", "Попытки"], ["retries", "Повторные попытки"],
  ["acceptanceReturns", "Возвраты Приёмщика"], ["averageWorkMinutes", "Работа, мин"], ["averageResourceWaitMinutes", "Ожидание ресурсов, мин"],
  ["averageQuotaWaitMinutes", "Ожидание квоты, мин"], ["averageOwnerWaitMinutes", "Ожидание владельца, мин"], ["acceptedCostUsd", "Известная стоимость принятых результатов, USD"],
  ["ownerInterventions", "Вмешательства владельца"], ["observedAutomaticRecoveries", "Автоматически восстановленные сбои"], ["repeatedFailures", "Повторные неисправности"],
];

const samples: Partial<Record<keyof Stats, keyof Stats>> = {
  firstAttemptSuccessRate: "firstAttemptSamples", averageWorkMinutes: "workSamples",
  averageResourceWaitMinutes: "resourceWaitSamples", averageQuotaWaitMinutes: "quotaWaitSamples",
  averageOwnerWaitMinutes: "ownerWaitSamples", acceptedCostUsd: "acceptedCostSamples",
};

function metric(stats: Stats, key: keyof Stats) {
  const raw = stats[key];
  const value = raw != null && (key === "successRate" || key === "firstAttemptSuccessRate") ? raw * 100 : raw;
  const sampleKey = samples[key];
  const count = sampleKey && stats[sampleKey];
  const total = key === "acceptedCostUsd" ? stats.verified : stats.tasks;
  const measured = count != null && total > 0 ? ` · учтено ${count} из ${total}` : "";
  const extra = key === "acceptedCostUsd" && stats.acceptedUnpaid ? ` · без оплаты ${stats.acceptedUnpaid}` : key === "observedAutomaticRecoveries" && stats.recoveredTasks ? ` · в поручениях ${stats.recoveredTasks}` : "";
  return (value?.toLocaleString("ru-RU", { maximumFractionDigits: key === "acceptedCostUsd" ? 6 : 2 }) ?? "Нет данных") + measured + extra;
}

function Groups({ label, rows }: { label: string; rows: Group[] }) {
  if (!rows.length) return null;
  return <details><summary>{label}</summary>
    <ul>{rows.map(({ key, stats }) => <li key={key ?? "unknown"}>{key ?? "Нет данных"} · поручений {stats.tasks} · приняты {stats.verified} · попыток {stats.attempts}</li>)}</ul>
  </details>;
}

function FailureHistorySummary({ history }: { history: FailureHistory }) {
  const causes = failureCauseLabels.flatMap(([cause, label]) => {
    const count = history.byCause[cause];
    return count ? [{ cause, label, count }] : [];
  }).sort((a, b) => b.count - a.count);

  return <details>
    <summary>Отказы за всю доступную историю · {history.totalFailures}</summary>
    <dl>
      <div><dt>Тестовые отказы</dt><dd>{history.testFailures}</dd></div>
      <div><dt>Отказы без даты</dt><dd>{history.undatedFailures}</dd></div>
      <div><dt>Неудачные поручения с повторами</dt><dd>{history.failuresWithRetries}</dd></div>
      <div><dt>Повторные попытки в неудачных поручениях</dt><dd>{history.retries}</dd></div>
      {causes.map(({ cause, label, count }) => <div key={cause}><dt>{label}</dt><dd>{count}</dd></div>)}
    </dl>
  </details>;
}

/** One error seen in several tasks is a defect of the system, not of a task. The date tells a live one from a cured one. */
function RecurringFailures({ rows }: { rows: NonNullable<Report["recurring"]> }) {
  if (!rows.length) return null;
  const label = new Map<string, string>(failureCauseLabels);
  return <details><summary>Повторяющиеся сбои · {rows.length}</summary>
    <ul>{rows.map(row => <li key={row.sample}><strong>{label.get(row.cause) ?? "Причина не установлена"}</strong> · {row.attempts} раз в {row.tasks} поручениях · последний {new Date(row.lastAt).toLocaleDateString("ru-RU")}
      <details><summary>Текст ошибки</summary><p>{row.sample}</p></details></li>)}</ul>
  </details>;
}

function OldTests({ apiBase, count, onDone }: { apiBase: string; count: number; onDone: () => void }) {
  const [note, setNote] = useState("");
  if (!count && !note) return null;
  return <p>{count ? <>Старых тестовых поручений: {count}. <button type="button" className="secretaryButton" onClick={() => {
    setNote("Убираю…");
    void workshopRequest<{ archived: string[] }>(apiBase, "/api/agent-ops/tasks/archive-old-tests", { method: "POST", body: "{}" }, true)
      .then(result => { setNote(`В архиве: ${result.archived.length}. Вернуть можно из раздела «Последние архивные».`); onDone(); }, error => setNote(humanError(error)));
  }}>Убрать в архив</button></> : null} {note ? <span role="status">{note}</span> : null}</p>;
}

export function WorkshopPerformance({ apiBase, owner }: { apiBase: string; owner: boolean }) {
  const [open, setOpen] = useState(false);
  const [period, setPeriod] = useState<Period>("week");
  const { revision } = useOwnerSession();
  const reportUrl = "/api/agent-ops/workshop-performance?period=" + period;
  const query = useWorkshopResource(apiBase + reportUrl + "@" + revision,
    signal => workshopRequest<{ report: Report }>(apiBase, reportUrl, { signal }, true),
    { enabled: owner && open, interval: 120_000 });
  const report = query.value?.report;
  return <details className="workshopDeskCard workshopDataNotice" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Эффективность Мастерской</summary>
    {!owner ? <p>Отчёт доступен после входа.</p> : null}
    {owner && open ? <>
      <label>Период <select value={period} onChange={event => setPeriod(event.target.value as Period)}>
        <option value="day">День</option><option value="week">Неделя</option><option value="month">Месяц</option>
      </select></label>
      <WorkshopDataNotice data={query} />
      {report?.period === period && query.state === "ready" ? <>
        <p>{new Date(report.from).toLocaleString("ru-RU")} — {new Date(report.to).toLocaleString("ru-RU")}</p>
        {report.coverage?.incompleteQueue ? <p role="status">Часть поручений не удалось прочитать.</p> : null}
        {report.coverage?.damagedJournals ? <p role="status">Повреждено журналов · {report.coverage.damagedJournals}. Время ожидания по ним исключено.</p> : null}
        {report.coverage?.projectsUnavailable ? <p role="status">Библиотека недоступна. Названия проектов не проверены.</p> : null}
        <dl>{counters.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{metric(report.overall, key)}</dd></div>)}</dl>
        <p>Отменено {report.cancelledTasks} · тестовых {report.testTasks} · без даты {report.undatedTasks}</p>
        <Groups label="Исполнители" rows={report.byExecutor} />
        <Groups label="Модели" rows={report.byModel} />
        <Groups label="Типы задач" rows={report.byKind} />
        <Groups label="Проекты" rows={report.byProject} />
        {report.failureHistory ? <FailureHistorySummary history={report.failureHistory} /> : null}
        <RecurringFailures rows={report.recurring ?? []} />
        <OldTests apiBase={apiBase} count={report.oldTests ?? 0} onDone={query.refresh} />
      </> : null}
    </> : null}
  </details>;
}
