import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";

export const HANG_MS = 5_000;
let delay: IntervalHistogram | undefined;
/** The first reading only starts the measurement, so the work of a cold start is not reported as a hang. */
export function serverResponsiveness(): { state: "ok" | "warning"; longestMs?: number } {
  if (!delay) { delay = monitorEventLoopDelay({ resolution: 50 }); delay.enable(); return { state: "ok" }; }
  const longestMs = Math.round(delay.max / 1e6);
  delay.reset();
  return { state: longestMs >= HANG_MS ? "warning" : "ok", longestMs };
}
