export function validPercent(value?: number) {
  return value != null && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
}

export function memoryPercent(memory?: { usedMiB: number; totalMiB: number }) {
  if (!memory) return undefined;
  const { usedMiB, totalMiB } = memory;
  if (!Number.isFinite(usedMiB) || !Number.isFinite(totalMiB) || totalMiB <= 0 || usedMiB < 0 || usedMiB > totalMiB) return undefined;
  return usedMiB / totalMiB * 100;
}

type Reading = { usedPercent?: number; resetsAt?: string; observedAt?: string };
type Window = Reading & { id: string; label: string };
export type QuotaReading = Reading & { state: string; source?: string; simulated?: boolean; windows?: Window[] };
const QUOTA_FRESH_MS = 30 * 60_000;

export function gaugeWindows(quota: QuotaReading, now = Date.now()) {
  if (quota.state !== "reported" || quota.simulated) return [];
  const windows: Window[] = quota.windows?.length ? quota.windows
    : quota.usedPercent != null ? [{ ...quota, id: "plan", label: "квота" }] : [];
  return windows.map(window => {
    // The ledger merges independent windows. A new weekly report cannot refresh the five-hour window.
    const observed = Date.parse(window.observedAt ?? "");
    const reset = window.resetsAt == null ? Infinity : Date.parse(window.resetsAt);
    const used = validPercent(window.usedPercent);
    const fresh = observed <= now && now - observed <= QUOTA_FRESH_MS && reset > now;
    return { ...window, left: fresh && used != null ? 100 - used : undefined, resetSince: reset <= now };
  });
}
