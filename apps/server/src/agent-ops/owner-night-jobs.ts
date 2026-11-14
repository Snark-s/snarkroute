import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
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
};

export function ownerNightJobsFile(directory: string): string { return join(directory, "night-jobs.json"); }

export function readOwnerNightJobs(directory: string): OwnerNightJob[] {
  const file = ownerNightJobsFile(directory);
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) as { jobs?: OwnerNightJob[] };
  return (parsed.jobs ?? []).filter(job => job && job.id && job.dailyAt && job.command && job.cwd);
}

export function registerOwnerNightJobs(scheduler: WorkshopScheduler, directory: string): void {
  let jobs: OwnerNightJob[] = [];
  try { jobs = readOwnerNightJobs(directory); } catch (error) { console.warn(`[night-jobs] ${ownerNightJobsFile(directory)}: ${String(error)}`); return; }
  for (const job of jobs) {
    scheduler.register({
      id: `owner.${job.id}`, title: job.title, owner: "owner", cadence: { dailyAt: job.dailyAt }, class: "heavy",
      note: job.note ?? `${job.command} ${(job.args ?? []).join(" ")} · ${job.cwd}`,
      // Re-read so the owner can switch a job off in night-jobs.json without a restart.
      enabled: () => { try { return readOwnerNightJobs(directory).find(item => item.id === job.id)?.enabled !== false; } catch { return false; } },
      run: async () => {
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
