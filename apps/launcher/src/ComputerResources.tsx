import { memoryPercent, validPercent } from "./dashboardReadings";
import { Cpu } from "lucide-react";
import { useAgentOpsStatus } from "./AgentOpsPanel";

function MemoryMeter({ label, memory }: { label: string; memory?: { usedMiB: number; totalMiB: number } }) {
  const value = memoryPercent(memory);
  const reading = value == null ? "нет данных" : `${(memory!.usedMiB / 1024).toFixed(1)} / ${(memory!.totalMiB / 1024).toFixed(1)} ГБ`;
  return <div className={`resourceColumn ${label.toLowerCase()}`}>
    <div className="resourceSegments" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value} aria-valuetext={reading}>
      {Array.from({ length: 18 }, (_, index) => <i key={index} className={value != null && index < Math.round(value / 100 * 18) ? "lit" : ""} />)}
    </div>
    <strong>{label}</strong><small>{reading}</small>
  </div>;
}

/** Uses the existing shared status poller; the dial shows measured GPU load, not an inferred CPU load. */
export function ComputerResources({ apiBase, compact = false }: { apiBase: string; compact?: boolean }) {
  const { status, error, data } = useAgentOpsStatus(apiBase);
  const resources = data.state === "ready" ? status?.resources : undefined;
  const load = validPercent(resources?.gpu?.utilizationPercent);
  const available = [memoryPercent(resources?.memory), load, memoryPercent(resources?.gpu)].filter(value => value != null).length;
  const state = data.state === "unauthorized" || data.state === "forbidden" ? "нет доступа"
    : error ? "нет связи" : !status ? "ожидание" : available === 0 ? "нет данных" : available < 3 ? "частично" : "онлайн";
  const point = (angle: number, radius: number) => ({ x: 80 + Math.sin(angle * Math.PI / 180) * radius, y: 80 - Math.cos(angle * Math.PI / 180) * radius });
  if (compact) {
    const gib = (memory?: { usedMiB: number; totalMiB: number }) => memoryPercent(memory) == null ? "—" : `${(memory!.usedMiB / 1024).toFixed(1)}/${Math.round(memory!.totalMiB / 1024)} ГБ`;
    return <a href="/desktop-memory" className="computerResourcesLine" aria-label="Ресурсы компьютера — открыть подробности по процессам" title={error || `Ресурсы компьютера: ${state}`}>
      <Cpu /><span>GPU {load == null ? "—" : `${Math.round(load)}%`}</span><span>RAM {gib(resources?.memory)}</span><span>VRAM {gib(resources?.gpu)}</span></a>;
  }
  // Clickable: opens Computer memory, where it shows who holds the resources and why.
  return <a href="/desktop-memory" className={`computerResources${available < 3 ? " stale" : ""}`} aria-label="Ресурсы компьютера — открыть подробности по процессам" title={error ? `${error} · открыть подробности` : "Нажми, чтобы увидеть, кто и зачем занимает ресурсы"}>
    <div className="resourcesHeading"><span><Cpu /> Ресурсы компьютера</span><small>{state}</small></div>
    <div className="resourcesInstruments">
      <MemoryMeter label="RAM" memory={resources?.memory} />
      <div className="resourceDial" role="meter" aria-label="Загрузка GPU" aria-valuemin={0} aria-valuemax={100} aria-valuenow={load} aria-valuetext={load == null ? "нет данных" : `${Math.round(load)}%`}>
        <svg viewBox="0 0 160 160" aria-hidden="true">
          <circle className="dialRim" cx="80" cy="80" r="74" />
          {Array.from({ length: 60 }, (_, index) => {
            const angle = -148 + index * 296 / 59, from = point(angle, 62), to = point(angle, 71);
            return <line key={index} x1={from.x} y1={from.y} x2={to.x} y2={to.y} className={load != null && index < Math.round(load / 100 * 60) ? "lit" : ""} />;
          })}
          <circle className="dialFace" cx="80" cy="80" r="54" />
        </svg>
        <div className="dialReading"><span>GPU</span><strong>{load == null ? "—" : Math.round(load)}{load != null ? <small>%</small> : null}</strong><em>загрузка</em></div>
      </div>
      <MemoryMeter label="VRAM" memory={resources?.gpu} />
    </div>
  </a>;
}
