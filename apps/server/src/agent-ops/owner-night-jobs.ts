import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WorkshopScheduler } from "./schedules";

/**
 * Owner's own recurring jobs (renders, batch scripts) on the Workshop clock instead of Windows Task Scheduler.
 * Declared in data/agent-ops/night-jobs.json; each job is "heavy" (skipped while the owner needs the computer) unless it
 * says class "light" (CPU only, low priority); `weekday` 1–7 (Monday–Sunday) makes it weekly instead of daily.
 * and starts its command outside SnarkRoute's process tree, so a restart does not kill a night render.
 * With `until` it keeps the command alive inside dailyAt…until (checked every 10 minutes); the command itself stops at the end.
 */
export type OwnerNightJob = {
  id: string; title: string; dailyAt: string; command: string; args?: string[]; cwd: string;
  enabled?: boolean; note?: string; log?: string;
  /** 1 — понедельник … 7 — воскресенье: раз в неделю в dailyAt. С `until` не сочетается. */
  weekday?: number;
  /** «light» — без видеокарты и с низким приоритетом: не ждёт, пока компьютер освободится. */
  class?: "light" | "heavy";
  /** End of the window (ЧЧ:ММ МСК): outside dailyAt…until the job does not start, even when overdue. */
  until?: string;
  /** Also run outside the window while the Workshop mode is «Компьютер свободен». */
  alsoWhenFree?: boolean;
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

export function registerOwnerNightJobs(scheduler: WorkshopScheduler, directory: string, notify?: (subject: string, body: string) => Promise<void>, currentMode?: () => Promise<string>): void {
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
    // With a window (until) the job is a keep-alive: every 10 minutes inside the window it checks its process and
    // starts it again if it is gone (15.11.2026: a SnarkRoute restart at 03:07 killed the render and nothing restarted it).
    const cadence = job.until ? { everyMs: 10 * 60_000 } : { dailyAt: job.dailyAt, weekday: job.weekday };
    const pidFile = join(job.cwd, `${job.id}.pid`);
    scheduler.register({
      id: `owner.${job.id}`, title: job.title, owner: "owner", cadence, class: job.class === "light" ? "light" : "heavy",
      note: job.note ?? `${job.command} ${(job.args ?? []).join(" ")} · ${job.cwd}`,
      // Re-read so the owner can switch a job off in night-jobs.json without a restart.
      enabled: () => { try { return readOwnerNightJobs(directory).find(item => item.id === job.id)?.enabled !== false; } catch { return false; } },
      run: async () => {
        // Outside the window only when the owner set «Компьютер свободен» (15.11.2026: «если днём поставлю свободен — можешь использовать»).
        const free = job.alsoWhenFree && currentMode ? (await currentMode().catch(() => undefined)) === "free" : false;
        if (job.until && !free && !insideWindow(job.dailyAt, job.until, Date.now())) return { skipped: `вне окна ${job.dailyAt}–${job.until} МСК и компьютер не свободен` };
        if (!existsSync(job.cwd)) throw new Error(`Нет папки ${job.cwd}`);
        const previous = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : 0;
        if (previous && alive(previous)) return { running: previous };
        const logFile = job.log ?? join(job.cwd, `${job.id}.launch.log`);
        mkdirSync(dirname(logFile), { recursive: true });
        const pid = process.platform === "win32" ? await startOutsideTree(job, logFile) : startDetached(job, logFile);
        writeFileSync(pidFile, String(pid));
        return { started: pid };
      }
    });
  }
}

function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } }

function startDetached(job: OwnerNightJob, logFile: string): number {
  const out = openSync(logFile, "a");
  const child = spawn(job.command, job.args ?? [], { cwd: job.cwd, detached: true, windowsHide: true, stdio: ["ignore", out, out] });
  child.unref();
  return child.pid ?? 0;
}

/** Windows: a "detached" child still dies with the launcher's job object; WMI starts it outside SnarkRoute's tree. */
async function startOutsideTree(job: OwnerNightJob, logFile: string): Promise<number> {
  const quote = (value: string) => /[\s"&|<>^]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
  const line = `cmd /d /c ${[job.command, ...(job.args ?? [])].map(quote).join(" ")} >> ${quote(logFile)} 2>&1`;
  const ps = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const script = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${ps(line)}; CurrentDirectory = ${ps(job.cwd)} }; if ($r.ReturnValue -ne 0) { throw "Win32_Process.Create $($r.ReturnValue)" }; $r.ProcessId`;
  const { execFile } = await import("node:child_process");
  const stdout = await new Promise<string>((resolve, reject) => execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 60_000, encoding: "utf8" },
    (error, out, err) => error ? reject(new Error(`${error.message} ${err}`.slice(0, 400))) : resolve(out)));
  const pid = Number(stdout.trim().split(/\s+/).pop());
  if (!pid) throw new Error(`WMI не вернул pid: ${stdout.slice(0, 200)}`);
  return pid;
}
