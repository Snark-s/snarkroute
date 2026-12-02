import type { ScheduleJob } from "../agent-ops/schedules";
import type { SnarkBridgeStatus } from "./snarkbridge-local";

/**
 * Owner, 02.12.2026: «Проверять бридж каждые полчаса. Если не отвечает — перезапустить».
 * The Windows task "SnarkBridge Watchdog" (5 min) stays the first line, but it gives up after three failed starts and
 * does not run on battery. This job is the second line on the Workshop clock: a full restart with a fresh attempt counter.
 */
export const BRIDGE_WATCH_INTERVAL_MS = 30 * 60_000;
const PROBES = 3, PROBE_PAUSE_MS = 20_000, RECOVERY_MS = 240_000, RECOVERY_POLL_MS = 5_000, NOTIFY_EVERY_MS = 24 * 3_600_000;

type Deps = {
  restart: (reason: string) => Promise<unknown>;
  notify?: (subject: string, body: string) => Promise<unknown> | unknown;
  status?: () => Promise<SnarkBridgeStatus>;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
};

export function snarkBridgeWatchJob(deps: Deps): ScheduleJob {
  const status = deps.status ?? (async () => (await import("./snarkbridge-local")).readSnarkBridgeStatus());
  const wait = deps.wait ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  let notifiedAt = 0;

  const run = async () => {
    let seen = await status();
    for (let probe = 1; ; probe++) {
      // The owner's stop (or parking) and a start or stop already in progress are not a failure.
      if (seen.ownerStopped) return { skipped: "owner_stopped" };
      if (seen.status === "starting" || seen.status === "stopping") return { skipped: seen.status };
      if (seen.status === "running") return { ok: true };
      if (probe === PROBES) break; // one miss can be a slow tool call or a late tunnel poll
      await wait(PROBE_PAUSE_MS);
      seen = await status();
    }
    const problem = seen.summary;
    try {
      await deps.restart(`Проверка раз в 30 минут: ${problem}`);
      for (let waited = 0; waited < RECOVERY_MS; waited += RECOVERY_POLL_MS) {
        await wait(RECOVERY_POLL_MS);
        seen = await status();
        if (seen.status === "running") return { restarted: true, problem };
        if (seen.operation?.phase === "failed") break;
      }
      throw new Error(`после перезапуска SnarkBridge не ответил: ${seen.summary}`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (now() - notifiedAt >= NOTIFY_EVERY_MS) {
        notifiedAt = now();
        try {
          await deps.notify?.("SnarkBridge не отвечает, перезапуск не помог",
            `Было: ${problem}\n\nПерезапуск: ${detail}\n\nСледующая попытка через 30 минут. Журнал — плитка SnarkBridge в Мастерской.`);
        } catch { /* the failure below is still recorded in agent_schedules */ }
      }
      throw error;
    }
  };

  return {
    id: "snarkbridge.watch", title: "SnarkBridge: проверка раз в 30 минут, перезапуск, если не отвечает", owner: "system",
    cadence: { everyMs: BRIDGE_WATCH_INTERVAL_MS }, class: "light", firstDelayMs: 10 * 60_000,
    note: "Остановленный владельцем мост не трогает; не перезапускает во время внешнего действия задачи.", run
  };
}
