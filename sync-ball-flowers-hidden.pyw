"""Windowless launcher for the existing Ball Flowers scheduled sync."""
import os
from pathlib import Path
import subprocess
import sys

base = Path(__file__).resolve().parent
batch = base / "sync-ball-flowers-auto.cmd"
try:
    result = subprocess.run(
        [os.environ.get("ComSpec", r"C:\Windows\System32\cmd.exe"), "/d", "/c", str(batch)],
        cwd=str(base),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW,
        check=False,
    )
    sys.exit(result.returncode)
except OSError as exc:
    with (base / "ball-flowers-sync-launcher-error.log").open("a", encoding="utf-8") as log:
        log.write(f"{exc}\n")
    sys.exit(1)
