import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { repoRoot } from "../server-paths";
import { launchBackgroundService, processAlive, PYTHON_LOG_ENV } from "./background-process";
import { managedLogPath } from "./service-logs";

/*
 * Workshop button for SnarkDeploy (deploy/snarkdeploy): one click runs the same backup as
 * SNARK_BACKUP.cmd through deploy/snarkdeploy/run_backup.py, windowless and detached, so a
 * SnarkRoute restart does not interrupt it. The runner writes a JSON status file; this module
 * only starts it and reads that file plus the newest recovery archive on the backup disk.
 */

export type BackupStepState = "pending" | "running" | "done" | "failed" | "skipped";
export type BackupRunStatus = {
  state: "running" | "done" | "failed" | "interrupted";
  pid?: number;
  startedAt?: string;
  finishedAt?: string | null;
  step?: string | null;
  steps?: { id: string; label: string; state: BackupStepState; note?: string; at?: string }[];
  bundle?: { name: string; bytes: number; sha256?: string | null } | null;
  secrets?: { name: string; bytes: number } | null;
  beget?: { ok: boolean; error?: string } | null;
  error?: string | null;
};
export type LatestBackup = { name: string; bytes: number; createdAt: string };
export type SnarkDeployStatus = {
  ok: true;
  running: boolean;
  recoveryFolder?: string;
  keyFound: boolean;
  latest?: LatestBackup;
  run?: BackupRunStatus;
};

export type SnarkDeployDeps = {
  statusFile: string;
  logPath: string;
  runner: string;
  drives: string[];
  alive: (pid: number | undefined) => boolean;
  launch: typeof launchBackgroundService;
  python: string;
};

const DRIVES = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map(letter => `${letter}:\\`);

export function defaultSnarkDeployDeps(): SnarkDeployDeps {
  return {
    statusFile: join(repoRoot, "apps", "server", "data", "snarkdeploy", "backup-status.json"),
    logPath: managedLogPath("snarkdeploy-backup"),
    runner: join(repoRoot, "deploy", "snarkdeploy", "run_backup.py"),
    drives: DRIVES,
    alive: processAlive,
    launch: launchBackgroundService,
    python: process.env.SNARKDEPLOY_PYTHON ?? "python"
  };
}

export class SnarkDeployBusyError extends Error {}

function findRecoveryFolder(deps: SnarkDeployDeps): string | undefined {
  for (const drive of deps.drives) {
    const folder = join(drive, "SnarkBackups");
    if (existsSync(join(folder, "SnarkDeploy", "snarkdeploy.py"))) return folder;
  }
  return undefined;
}

function keyFileFound(deps: SnarkDeployDeps): boolean {
  return deps.drives.some(drive => existsSync(join(drive, "SnarkRecoveryKey", "SNARK_RECOVERY_PASSWORD.txt")));
}

function newestBackup(folder: string): LatestBackup | undefined {
  let best: LatestBackup | undefined;
  let bestTime = 0;
  for (const name of readdirSync(folder)) {
    if (!/^snark-recovery-\d{8}-\d{6}\.zip$/.test(name)) continue;
    const stat = statSync(join(folder, name));
    if (stat.mtimeMs > bestTime) {
      bestTime = stat.mtimeMs;
      best = { name, bytes: stat.size, createdAt: stat.mtime.toISOString() };
    }
  }
  return best;
}

function readRun(deps: SnarkDeployDeps): BackupRunStatus | undefined {
  if (!existsSync(deps.statusFile)) return undefined;
  try {
    const run = JSON.parse(readFileSync(deps.statusFile, "utf8")) as BackupRunStatus;
    // A runner that died without writing its result (reboot, killed tree) is not "running".
    // The launch placeholder has no pid yet; the runner replaces it within seconds.
    const placeholderFresh = run.pid === undefined && Date.now() - Date.parse(run.startedAt ?? "") < 60_000;
    if (run.state === "running" && !placeholderFresh && !deps.alive(run.pid)) return { ...run, state: "interrupted" };
    return run;
  } catch {
    return undefined;
  }
}

export function readSnarkDeployStatus(deps: SnarkDeployDeps = defaultSnarkDeployDeps()): SnarkDeployStatus {
  const recoveryFolder = findRecoveryFolder(deps);
  const run = readRun(deps);
  return {
    ok: true,
    running: run?.state === "running",
    keyFound: keyFileFound(deps),
    ...(recoveryFolder ? { recoveryFolder } : {}),
    ...(recoveryFolder ? (() => { const latest = newestBackup(recoveryFolder); return latest ? { latest } : {}; })() : {}),
    ...(run ? { run } : {})
  };
}

let launching = false;

export async function startSnarkDeployBackup(deps: SnarkDeployDeps = defaultSnarkDeployDeps()): Promise<SnarkDeployStatus> {
  if (launching || readRun(deps)?.state === "running") throw new SnarkDeployBusyError("Резервная копия уже делается.");
  const before = readSnarkDeployStatus(deps);
  if (!before.recoveryFolder) throw new Error("Не найден диск с папкой SnarkBackups\\SnarkDeploy. Подключите диск копий.");
  if (!before.keyFound) throw new Error("Не найден диск с SnarkRecoveryKey\\SNARK_RECOVERY_PASSWORD.txt.");
  launching = true;
  try {
    await mkdir(dirname(deps.statusFile), { recursive: true });
    await writeFile(deps.statusFile, JSON.stringify({ state: "running", startedAt: new Date().toISOString(), step: null } satisfies BackupRunStatus), "utf8");
    const launch = await deps.launch({
      label: "SnarkDeploy backup",
      command: deps.python,
      args: [deps.runner, "--status", deps.statusFile, "--output", before.recoveryFolder],
      cwd: dirname(deps.runner),
      logPath: deps.logPath,
      env: { ...process.env, ...PYTHON_LOG_ENV }
    });
    if (launch.exitedEarly && readRun(deps)?.state === "running") {
      await writeFile(deps.statusFile, JSON.stringify({ state: "failed", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), error: `Запуск копии сразу завершился (код ${launch.exitCode ?? "?"}); журнал: ${deps.logPath}` } satisfies BackupRunStatus), "utf8");
    }
    return readSnarkDeployStatus(deps);
  } catch (error) {
    await writeFile(deps.statusFile, JSON.stringify({ state: "failed", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) } satisfies BackupRunStatus), "utf8").catch(() => undefined);
    throw error;
  } finally {
    launching = false;
  }
}
