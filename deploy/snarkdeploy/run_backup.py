#!/usr/bin/env python3
"""Non-interactive SNARK_BACKUP for the Workshop button.

Same steps as SNARK_BACKUP.cmd (doctor, snapshot, encrypted secrets, Beget) plus a verify of
the new bundle, without console prompts. Progress goes to stdout (the caller's log) and to a
JSON status file that the Workshop tile reads. Before the snapshot the portable tools on the
recovery disk are refreshed from this folder, so the disk always restores with current code.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import string
import subprocess
import sys
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOL_FILES = (
    "snarkdeploy.py", "manifest.json", "secrets_archive.py", "beget_sync.py", "run_backup.py",
    "SNARK_BACKUP.cmd", "SNARK_RESTORE.cmd", "bootstrap.ps1", "README.md", "test_snarkdeploy.py",
)
STEPS = (
    ("tools", "Обновление инструментов на диске копии"),
    ("doctor", "Проверка компьютера"),
    ("snapshot", "Снимок Мастерской"),
    ("verify", "Проверка архива"),
    ("secrets", "Зашифрованные секреты"),
    ("beget", "Копия на Beget"),
)


def now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def find_recovery_folder() -> Path | None:
    for letter in string.ascii_uppercase:
        candidate = Path(f"{letter}:\\SnarkBackups")
        if (candidate / "SnarkDeploy" / "snarkdeploy.py").is_file():
            return candidate
    return None


def find_key_file() -> Path | None:
    configured = os.environ.get("SNARK_KEY_FILE")
    if configured and Path(configured).is_file():
        return Path(configured)
    for letter in string.ascii_uppercase:
        candidate = Path(f"{letter}:\\SnarkRecoveryKey\\SNARK_RECOVERY_PASSWORD.txt")
        if candidate.is_file():
            return candidate
    return None


class Status:
    def __init__(self, path: Path):
        self.path = path
        self.data = {
            "state": "running", "pid": os.getpid(), "startedAt": now(), "finishedAt": None,
            "step": None, "steps": [{"id": sid, "label": label, "state": "pending"} for sid, label in STEPS],
            "bundle": None, "secrets": None, "beget": None, "error": None,
        }
        self.save()

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temp = self.path.with_suffix(self.path.suffix + ".partial")
        temp.write_text(json.dumps(self.data, ensure_ascii=False, indent=2), encoding="utf-8")
        temp.replace(self.path)

    def step(self, sid: str, state: str, note: str | None = None) -> None:
        for item in self.data["steps"]:
            if item["id"] == sid:
                item["state"] = state
                if note:
                    item["note"] = note
                item["at"] = now()
        self.data["step"] = sid
        self.save()

    def finish(self, state: str, error: str | None = None) -> None:
        self.data.update(state=state, finishedAt=now(), error=error)
        self.save()


def run_step(args: list[str]) -> tuple[int, str]:
    """Run one tool, echo its output to our stdout (the log) and keep it for parsing."""
    print(f"$ {' '.join(args)}", flush=True)
    env = {**os.environ, "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8"}
    process = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                               env=env, text=True, encoding="utf-8", errors="replace")
    lines = []
    assert process.stdout is not None
    for line in process.stdout:
        sys.stdout.write(line)
        sys.stdout.flush()
        lines.append(line)
    return process.wait(), "".join(lines)


def tail(text: str, limit: int = 600) -> str:
    return text.strip()[-limit:]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--status", type=Path, required=True)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--key-file", type=Path)
    parser.add_argument("--keep", type=int, default=2)
    parser.add_argument("--skip-beget", action="store_true")
    args = parser.parse_args()

    status = Status(args.status)
    python = sys.executable
    try:
        output = args.output or find_recovery_folder()
        if not output:
            raise RuntimeError("Не найден диск с папкой SnarkBackups\\SnarkDeploy. Подключите диск копий.")
        key = args.key_file or find_key_file()
        if not key:
            raise RuntimeError("Не найден диск с SnarkRecoveryKey\\SNARK_RECOVERY_PASSWORD.txt.")
        status.data.update(output=str(output), keyDrive=str(key.drive or key.anchor))
        print(f"Recovery folder: {output}\nPassword drive: {key.drive}", flush=True)

        status.step("tools", "running")
        tools = output / "SnarkDeploy"
        tools.mkdir(parents=True, exist_ok=True)
        for name in TOOL_FILES:
            source = HERE / name
            if source.is_file():
                shutil.copy2(source, tools / name)
        status.step("tools", "done")

        status.step("doctor", "running")
        code, text = run_step([python, str(HERE / "snarkdeploy.py"), "doctor"])
        if code != 0:
            status.step("doctor", "failed", tail(text))
            raise RuntimeError("Проверка компьютера не прошла: " + tail(text, 300))
        status.step("doctor", "done")

        status.step("snapshot", "running")
        code, text = run_step([python, str(HERE / "snarkdeploy.py"), "snapshot", "--output", str(output)])
        bundle = re.search(r"^Bundle: (.+)$", text, re.M)
        digest = re.search(r"^SHA256: ([0-9a-f]{64})", text, re.M)
        if code != 0 or not bundle:
            status.step("snapshot", "failed", tail(text))
            raise RuntimeError("Снимок не создан: " + tail(text, 300))
        bundle_path = Path(bundle.group(1).strip())
        status.data["bundle"] = {"path": str(bundle_path), "name": bundle_path.name,
                                 "bytes": bundle_path.stat().st_size, "sha256": digest.group(1) if digest else None}
        status.step("snapshot", "done")

        status.step("verify", "running")
        code, text = run_step([python, str(HERE / "snarkdeploy.py"), "verify", str(bundle_path)])
        if code != 0:
            status.step("verify", "failed", tail(text))
            raise RuntimeError("Архив не прошёл проверку: " + tail(text, 300))
        status.step("verify", "done")

        status.step("secrets", "running")
        code, text = run_step([python, str(HERE / "secrets_archive.py"), "backup", "--output", str(output),
                               "--key-file", str(key)])
        if code != 0:
            status.step("secrets", "failed", tail(text))
            raise RuntimeError("Архив секретов не создан: " + tail(text, 300))
        archives = sorted(output.glob("snark-secrets-*.zip"), key=lambda p: p.stat().st_mtime, reverse=True)
        if archives:
            status.data["secrets"] = {"name": archives[0].name, "bytes": archives[0].stat().st_size}
        status.step("secrets", "done")

        if args.skip_beget:
            status.step("beget", "skipped")
        else:
            status.step("beget", "running")
            code, text = run_step([python, str(tools / "beget_sync.py"), "--source", str(output),
                                   "--keep", str(args.keep)])
            # As in SNARK_BACKUP.cmd: a failed upload leaves the local backup complete.
            status.data["beget"] = {"ok": code == 0, **({} if code == 0 else {"error": tail(text, 300)})}
            status.step("beget", "done" if code == 0 else "failed", None if code == 0 else tail(text))
        status.finish("done")
        print("BACKUP COMPLETE", flush=True)
        return 0
    except Exception as error:  # noqa: BLE001 - every failure is reported in the status file
        for item in status.data["steps"]:
            if item["state"] == "running":
                item["state"] = "failed"
        status.finish("failed", str(error))
        print(f"BACKUP FAILED: {error}", flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
