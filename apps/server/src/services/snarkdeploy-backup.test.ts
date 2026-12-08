import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readSnarkDeployStatus, SnarkDeployBusyError, startSnarkDeployBackup, type SnarkDeployDeps } from "./snarkdeploy-backup";

function fixture(options: { disk?: boolean; key?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "snarkdeploy-"));
  const disk = join(root, "X");
  const keyDisk = join(root, "I");
  if (options.disk !== false) {
    mkdirSync(join(disk, "SnarkBackups", "SnarkDeploy"), { recursive: true });
    writeFileSync(join(disk, "SnarkBackups", "SnarkDeploy", "snarkdeploy.py"), "");
  }
  if (options.key !== false) {
    mkdirSync(join(keyDisk, "SnarkRecoveryKey"), { recursive: true });
    writeFileSync(join(keyDisk, "SnarkRecoveryKey", "SNARK_RECOVERY_PASSWORD.txt"), "x".repeat(30));
  }
  const launch = vi.fn<Parameters<SnarkDeployDeps["launch"]>, ReturnType<SnarkDeployDeps["launch"]>>(async () => ({ pid: 4242, logPath: join(root, "log") }));
  const deps: SnarkDeployDeps = {
    statusFile: join(root, "state", "backup-status.json"),
    logPath: join(root, "log"),
    runner: join(root, "deploy", "run_backup.py"),
    drives: [disk, keyDisk],
    alive: pid => pid === 4242,
    launch,
    python: "python"
  };
  return { root, disk, deps, launch };
}

describe("snarkdeploy backup button", () => {
  it("reports the newest recovery archive on the backup disk", () => {
    const { disk, deps } = fixture();
    const folder = join(disk, "SnarkBackups");
    writeFileSync(join(folder, "snark-recovery-20261012-201701.zip"), "old");
    writeFileSync(join(folder, "snark-recovery-20261208-120000.zip"), "newer");
    writeFileSync(join(folder, "snark-secrets-20261208-120500.zip"), "secret");
    utimesSync(join(folder, "snark-recovery-20261012-201701.zip"), new Date("2026-10-12"), new Date("2026-10-12"));
    const status = readSnarkDeployStatus(deps);
    expect(status.recoveryFolder).toBe(folder);
    expect(status.keyFound).toBe(true);
    expect(status.latest).toMatchObject({ name: "snark-recovery-20261208-120000.zip", bytes: 5 });
    expect(status.running).toBe(false);
  });

  it("launches the runner detached with the found disk and refuses a second run", async () => {
    const { disk, deps, launch } = fixture();
    const status = await startSnarkDeployBackup(deps);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch.mock.calls[0]![0]).toMatchObject({ command: "python", args: [deps.runner, "--status", deps.statusFile, "--output", join(disk, "SnarkBackups")] });
    expect(status.running).toBe(true);
    // The runner now owns the status file with its pid.
    writeFileSync(deps.statusFile, JSON.stringify({ state: "running", pid: 4242, startedAt: new Date().toISOString() }));
    await expect(startSnarkDeployBackup(deps)).rejects.toBeInstanceOf(SnarkDeployBusyError);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("shows a dead runner as interrupted and allows a new run", async () => {
    const { deps, launch } = fixture();
    mkdirSync(join(deps.statusFile, ".."), { recursive: true });
    writeFileSync(deps.statusFile, JSON.stringify({ state: "running", pid: 99, startedAt: "2026-12-08T10:00:00Z", step: "snapshot" }));
    expect(readSnarkDeployStatus(deps).run?.state).toBe("interrupted");
    await startSnarkDeployBackup(deps);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("does not start without the backup disk or the password disk", async () => {
    const noDisk = fixture({ disk: false });
    await expect(startSnarkDeployBackup(noDisk.deps)).rejects.toThrow(/SnarkBackups/);
    const noKey = fixture({ key: false });
    await expect(startSnarkDeployBackup(noKey.deps)).rejects.toThrow(/SNARK_RECOVERY_PASSWORD/);
    expect(noDisk.launch).not.toHaveBeenCalled();
    expect(noKey.launch).not.toHaveBeenCalled();
  });

  it("records a launch failure in the status file", async () => {
    const { deps, launch } = fixture();
    launch.mockRejectedValueOnce(new Error("python not found"));
    await expect(startSnarkDeployBackup(deps)).rejects.toThrow(/python not found/);
    expect(JSON.parse(readFileSync(deps.statusFile, "utf8"))).toMatchObject({ state: "failed", error: "python not found" });
  });
});
