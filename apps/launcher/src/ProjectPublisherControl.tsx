import { ArrowUpRight, CheckCircle2, Circle, LoaderCircle, Play, Square } from "lucide-react";
import { humanError } from "./workshopResource";
import { useProjectPublisher } from "./projectPublisherStore";

export function ProjectPublisherControl({ logAlert = false }: { logAlert?: boolean }) {
  const { status, stale, action, error, start, stop } = useProjectPublisher();
  const running = Boolean(status?.running);
  const external = Boolean(status?.external);
  const working = Boolean(action) || Boolean(status?.operation && ["starting", "stopping"].includes(status.operation.state));
  const label = stale ? "нет свежих данных" : !status ? "проверяю" : external ? "занят вне Мастерской" : running ? status?.healthy ? "работает" : "запущен" : "остановлен";
  const canChange = Boolean(status?.available) && !external && !stale && !working;

  return <span className="publisherControl">
    <span className={`runtimeMini publisherMini ${stale ? "stale" : running ? "ready" : status ? "stopped" : ""} ${external || error ? "error" : ""}`} title={`Project Publisher: ${label} · правый клик: терминал`} data-service-id="publisher" data-service-label="Publisher" data-log-alert={logAlert || undefined}>
      <span className="runtimeMiniDot" />
      <span>Publisher</span>
      <button type="button" aria-label={`${running ? "Остановить" : "Запустить"} Project Publisher`} title={`${running ? "Остановить" : "Запустить"} Project Publisher`} disabled={!canChange} onClick={() => void (running ? stop() : start())}>
        {working ? <LoaderCircle className="spin" /> : running ? <Square /> : <Play />}
      </button>
    </span>
    {error ? <span className="publisherError" role="alert">{humanError(error)}</span> : null}
  </span>;
}

export function ProjectPublisherCard() {
  const { status, stale, action, error, start } = useProjectPublisher();
  const healthy = Boolean(status?.running && status.healthy);
  const busy = Boolean(action) || Boolean(status?.operation && ["starting", "stopping"].includes(status.operation.state));
  return <div className="appCard violet" style={{ animationDelay: "330ms" }}>
    <button className="cardMain" onClick={() => void start()} disabled={stale || busy || !status?.available || status.external} title="Открыть Project Publisher">
      <span className="cardGlow" />
      <span className="appIcon branded"><img src="/project-publisher-icon.png" alt="" /></span>
      <span className="appCopy"><strong>Project Publisher</strong><small>Подготовка и публикация проектов</small></span>
      <span className="cardFooter">
        <span className={healthy && !stale ? "status on" : "status"}>{healthy && !stale ? <CheckCircle2 /> : <Circle />}{stale ? "нет связи" : busy ? "запускается" : healthy ? "работает" : "готово"}</span>
        {busy ? <LoaderCircle className="spin" /> : <ArrowUpRight />}
      </span>
    </button>
    {error ? <p className="publisherCardError" role="alert">{humanError(error)}</p> : null}
  </div>;
}
