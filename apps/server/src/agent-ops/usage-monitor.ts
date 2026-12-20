import type { QuotaWindow } from "./quota-ledger";

export type UsageSample = { id: string; usedPercent: number; observedAt: string; resetsAt: string };
const HOUR = 3600000;
const MAX_AGE = 30 * 60000;
const HISTORY_AGE = 2 * HOUR;
export function appendUsageSamples(history: UsageSample[], windows: QuotaWindow[], now: number): UsageSample[] {
  const next = history.filter(s => Date.parse(s.observedAt) >= now - HISTORY_AGE && Date.parse(s.resetsAt) > now);
  for (const w of windows) {
    if (!w.observedAt || !w.resetsAt || !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100 || !(Date.parse(w.resetsAt) > now) || !Number.isFinite(Date.parse(w.observedAt))) continue;
    const last = [...next].reverse().find(s => s.id === w.id);
    if (last && Date.parse(last.observedAt) >= Date.parse(w.observedAt)) continue;
    if (last && (last.resetsAt !== w.resetsAt || last.usedPercent > w.usedPercent)) {
      for (let i = next.length - 1; i >= 0; i--) if (next[i].id === w.id) next.splice(i, 1);
    }
    next.push({ id: w.id, usedPercent: w.usedPercent, observedAt: w.observedAt, resetsAt: w.resetsAt });
  }
  return next.slice(-240);
}

export function usageTrend(report: QuotaWindow | undefined, history: UsageSample[], cap: number, now: number) {
  const unknown = { ratePercentPerHour: null, estimatedExhaustionAt: null, estimatedReserveAt: null, warning: null } as { ratePercentPerHour: number | null; estimatedExhaustionAt: string | null; estimatedReserveAt: string | null; warning: string | null };
  if (!report?.observedAt || !report.resetsAt || !Number.isFinite(report.usedPercent)) return unknown;
  const observed = Date.parse(report.observedAt), reset = Date.parse(report.resetsAt);
  if (!Number.isFinite(observed) || !Number.isFinite(reset) || now - observed > MAX_AGE || observed > now || reset <= now) return unknown;
  const points = history.filter(s => s.id === report.id && s.resetsAt === report.resetsAt && Date.parse(s.observedAt) >= observed - MAX_AGE && Date.parse(s.observedAt) <= observed);
  const first = points[0];
  const warning = report.usedPercent >= 95 ? "Осталось не более 5% квоты" : report.usedPercent >= cap ? "Достигнут резерв владельца" : null;
  if (!first || observed - Date.parse(first.observedAt) < 60000 || report.usedPercent <= first.usedPercent) return { ...unknown, warning };
  const rate = (report.usedPercent - first.usedPercent) / ((observed - Date.parse(first.observedAt)) / HOUR);
  const estimate = (target: number) => {
    if (target <= report.usedPercent) return null;
    const at = observed + (target - report.usedPercent) / rate * HOUR;
    return at > now && at < reset ? new Date(at).toISOString() : null;
  };
  const exhausted = estimate(100), reserve = estimate(cap);
  return { ratePercentPerHour: Math.round(rate * 10) / 10, estimatedExhaustionAt: exhausted, estimatedReserveAt: reserve,
    warning: warning ?? (exhausted && Date.parse(exhausted) - now <= HOUR ? "При текущем темпе квота может исчерпаться в течение часа" : rate >= 20 ? "Высокий темп расхода" : null) };
}
