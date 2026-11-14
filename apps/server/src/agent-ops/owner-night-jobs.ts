import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WorkshopScheduler } from "./schedules";

/**
 * Owner's own recurring jobs (renders, batch scripts) on the Workshop clock instead of Windows Task Scheduler.
 * Declared in data/agent-ops/night-jobs.json; each job is "heavy" (skipped while the owner needs the computer)
 * and starts its command as a detached process, so a SnarkRoute restart does not kill a night render.
 * The command itself owns its time window (e.g. «stop at 10:30»); the clock only starts it once a day.
 */
export type OwnerNightJob = {
  id: string; title: string; dailyAt: string; command: string; args?: string[]; cwd: string;
  enabled?: boolean; note?: string; log?: string;
  /** End of the window (ЧЧ:ММ МСК): outside dailyAt…until the job does not start, even when overdue. */
  until?: string;
};

/** Is `now` inside [from, until) Moscow time; the window may cross midnight. */
export function insideWindow(from: string, until: string, now: number): boolean {
  const minutes = (value: string) => { const [h, m] = value.split(":").map(Number); return h * 60 + m; };
  const moscow = new Date(now + 3 * 60 * 60_000);
  const current = moscow.getUTCHours() * 60 + moscow.getUTCMinutes();
  const start = minutes(from), end = minutes(until);
  return start <= end ? current >= start && current < end : current >= start || current < end;
}

export function ownerNightJobsFile(directory: string): string { return join(directory, "night-jobs.json"); }

export function readOwnerNightJobs(directory: string): OwnerNightJob[] {
  const file = ownerNightJobsFile(directory);
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) as { jobs?: OwnerNightJob[] };
  return (parsed.jobs ?? []).filter(job => job && job.id && job.dailyAt && job.command && job.cwd);
}

/** A job reports to the owner by leaving `<cwd>/<id>.notice.txt` (first line — subject); the Secretary delivers it. */
export function noticeFile(job: OwnerNightJob): string { return join(job.cwd, `${job.id}.notice.txt`); }

export function registerOwnerNightJobs(scheduler: WorkshopScheduler, directory: string, notify?: (subject: string, body: string) => Promise<void>): void {
  let jobs: OwnerNightJob[] = [];
  try { jobs = readOwnerNightJobs(directory); } catch (error) { console.warn(`[night-jobs] ${ownerNightJobsFile(directory)}: ${String(error)}`); return; }
  if (notify && jobs.length) scheduler.register({
    id: "owner.night-jobs.notices", title: "Ночные задания владельца → извещения через Секретаря", owner: "app:secretary", cadence: { everyMs: 60_000 }, class: "light",
    note: "Забирает <id>.notice.txt из папки задания, отправляет владельцу письмом и в Telegram, переименовывает в .sent.txt.",
    run: async () => {
      let sent = 0;
      for (const job of jobs) {
        const file = noticeFile(job);
        if (!existsSync(file)) continue;
        const [subject, ...rest] = readFileSync(file, "utf8").replace(/^﻿/, "").trim().split(/\r?\n/);
        await notify(subject || job.title, rest.join("\n").trim() || job.title);
        renameSync(file, file.replace(/\.notice\.txt$/, `.notice.${Date.now()}.sent.txt`));
        sent += 1;
      }
      return { sent };
    } });
  for (const job of jobs) {
    scheduler.register({
      id: `owner.${job.id}`, title: job.title, owner: "owner", cadence: { dailyAt: job.dailyAt }, class: "heavy",
      note: job.note ?? `${job.command} ${(job.args ?? []).join(" ")} · ${job.cwd}`,
      // Re-read so the owner can switch a job off in night-jobs.json without a restart.
      enabled: () => { try { return readOwnerNightJobs(directory).find(item => item.id === job.id)?.enabled !== false; } catch { return false; } },
      run: async () => {
        // A first registration or a restart makes an overdue job run at once; a night job must not start in the daytime.
        if (job.until && !insideWindow(job.dailyAt, job.until, Date.now())) return { skipped: `вне окна ${job.dailyAt}–${job.until} МСК` };
        if (!existsSync(job.cwd)) throw new Error(`Нет папки ${job.cwd}`);
        const logFile = job.log ?? join(job.cwd, `${job.id}.launch.log`);
        mkdirSync(dirname(logFile), { recursive: true });
        const out = openSync(logFile, "a");
        const child = spawn(job.command, job.args ?? [], { cwd: job.cwd, detached: true, windowsHide: true, stdio: ["ignore", out, out] });
        await new Promise<void>((resolve, reject) => { child.once("spawn", () => resolve()); child.once("error", reject); });
        child.unref();
        return { pid: child.pid };
      }
    });
  }
}
