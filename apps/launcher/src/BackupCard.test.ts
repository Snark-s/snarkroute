import { describe, expect, it } from "vitest";
import { describeBackup } from "./BackupCard";

describe("backup tile text", () => {
  it("names the running step", () => {
    expect(describeBackup({ running: true, keyFound: true, recoveryFolder: "X:\\SnarkBackups", run: { state: "running", steps: [
      { id: "tools", label: "Обновление инструментов", state: "done" },
      { id: "snapshot", label: "Снимок Мастерской", state: "running" }
    ] } }, "")).toBe("Делается: Снимок Мастерской…");
  });
  it("tells which disk is missing before offering a run", () => {
    expect(describeBackup({ running: false, keyFound: true }, "")).toMatch(/Диск копий/);
    expect(describeBackup({ running: false, keyFound: false, recoveryFolder: "X:\\SnarkBackups" }, "")).toMatch(/паролем/);
  });
  it("shows the last backup and whether Beget got it", () => {
    const text = describeBackup({ running: false, keyFound: true, recoveryFolder: "X:\\SnarkBackups",
      latest: { name: "snark-recovery-20261208-160000.zip", bytes: 5_200_000_000, createdAt: "2026-12-08T13:00:00Z" },
      run: { state: "done", beget: { ok: false, error: "timeout" } } }, "");
    expect(text).toMatch(/^Последняя: .* · 5,2 ГБ · Beget не обновлён$/);
  });
  it("shows the failure reason", () => {
    expect(describeBackup({ running: false, keyFound: true, recoveryFolder: "X:\\SnarkBackups", run: { state: "failed", error: "Снимок не создан" } }, "")).toBe("Не удалась: Снимок не создан");
  });
});
