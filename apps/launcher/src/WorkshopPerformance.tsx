import { useState } from "react";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import { useWorkshopResource } from "./workshopActivity";

type Period = "day" | "week" | "month";
type Stats = {
  tasks: number; verified: number; failed: number; attempts: number; retries: number; acceptanceReturns: number;
  successRate?: number; firstAttemptSuccessRate?: number; averageWorkMinutes?: number; averageResourceWaitMinutes?: number;
  averageQuotaWaitMinutes?: number; averageOwnerWaitMinutes?: number; acceptedCostUsd?: number; ownerInterventions: number;
  observedAutomaticRecoveries: number; repeatedFailures: number;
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
  ["no_attempt", "Нет попытки"],
  ["unknown", "Причина не установлена"],
] as const;

type FailureHistory = {
  totalFailures: number; testFailures: number; undatedFailures: number; failuresWithRetries: number; retries: number;
  byCause: Partial<Record<(typeof failureCauseLabels)[number][0], number>>;
};

type Group = { key?: string; stats: Stats };
type Report = {
  period: Period; from: string; to: string; overall: Stats; undatedTasks: number; testTasks: number; cancelledTasks: number;
  byExecutor: Group[]; byModel: Group[]; byKind: Group[]; byProject: Group[]; failureHistory?: FailureHistory;
};

const counters: Array<[keyof Stats, string]> = [
  ["successRate", "Доля принятых, %"], ["firstAttemptSuccessRate", "Приняты с первой попытки, %"], ["tasks", "Поручения"], ["verified", "Приняты"], ["failed", "Завершены с ошибкой"], ["attempts", "Попытки"], ["retries", "Повторные попытки"],
  ["acceptanceReturns", "Возвраты Приёмщика"], ["averageWorkMinutes", "Работа, мин"], ["averageResourceWaitMinutes", "Ожидание ресурсов, мин"],
  ["averageQuotaWaitMinutes", "Ожидание квоты, мин"], ["averageOwnerWaitMinutes", "Ожидание владельца, мин"], ["acceptedCostUsd", "Стоимость принятых результатов, USD"],
  ["ownerInterventions", "Решения владельца"], ["observedAutomaticRecoveries", "Автоматические восстановления"], ["repeatedFailures", "Повторные ошибки"],
];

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
      {report ? <>
        <dl>{counters.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{(key === "successRate" || key === "firstAttemptSuccessRate" ? report.overall[key] == null ? undefined : report.overall[key] * 100 : report.overall[key])?.toLocaleString("ru-RU", { maximumFractionDigits: 2 }) ?? "Нет данных"}</dd></div>)}</dl>
        <p>Отменено {report.cancelledTasks} · тестовых {report.testTasks} · без даты {report.undatedTasks}</p>
        <Groups label="Исполнители" rows={report.byExecutor} />
        <Groups label="Модели" rows={report.byModel} />
        <Groups label="Типы задач" rows={report.byKind} />
        <Groups label="Проекты" rows={report.byProject} />
        {report.failureHistory ? <FailureHistorySummary history={report.failureHistory} /> : null}
      </> : null}
    </> : null}
  </details>;
}
