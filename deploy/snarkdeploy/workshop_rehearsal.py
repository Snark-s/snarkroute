"""Verify a snapshot and rehearse rollback of selected Workshop components offline."""
import argparse
import hashlib
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from snarkdeploy import is_linklike, sha256_file

ROOT = Path(__file__).resolve().parents[2]
DEPLOY = ROOT / "deploy" / "snarkdeploy" / "snarkdeploy.py"
STATE_FILES = ("goals.json", "computer-mode.json", "schedules.json")


def run(*command):
    result = subprocess.run(command, cwd=ROOT, text=True, encoding="utf-8", errors="replace", capture_output=True)
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or result.stdout.strip())
    return result.stdout.splitlines()


def snapshot(input_root, output):
    components = [
        {"id": path.name, "path": str(path), "strategy": "copy", "snapshot": True}
        for path in sorted(input_root.iterdir())
    ]
    manifest = output.parent / "copy-manifest.json"
    manifest.write_text(json.dumps({"variables": {}, "components": components}), encoding="utf-8")
    args = [arg for item in components for arg in ("--component", item["id"])]
    run(sys.executable, "-B", DEPLOY, "snapshot", "--manifest", manifest, "--output", output, *args)
    bundle, = output.glob("*.zip")
    run(sys.executable, "-B", DEPLOY, "verify", bundle)
    return bundle


def copy_stable(source, target):
    if is_linklike(source) or not source.is_file():
        raise RuntimeError("The input must be a regular file")
    data = source.read_bytes()
    if data != source.read_bytes():
        raise RuntimeError(f"Input changed during snapshot: {source.name}")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    return hashlib.sha256(data).hexdigest()


def import_build(source, target):
    if is_linklike(source):
        raise RuntimeError("Launcher build must be a regular directory")
    digests = {}
    for path in sorted(source.rglob("*")):
        if is_linklike(path):
            raise RuntimeError("Launcher build contains a link")
        if path.is_file():
            relative = path.relative_to(source)
            digests[relative.as_posix()] = copy_stable(path, target / relative)
    if "index.html" not in digests:
        raise RuntimeError("Launcher build has no index.html")
    return digests


def check_launcher(root):
    index = root / "index.html"
    if not index.is_file():
        raise RuntimeError("Launcher index is missing")
    urls = re.findall(r'(?:src|href)="(/assets/[^"]+)"', index.read_text(encoding="utf-8"))
    if not urls or not all((root / url.lstrip("/")).is_file() for url in urls):
        raise RuntimeError("Launcher assets do not match index")


def check_api(root, tasks):
    lines = run("node", ROOT / "apps/server/node_modules/tsx/dist/cli.mjs",
                ROOT / "apps/server/scripts/workshop-rehearsal-agent-ops.ts", root, *tasks)
    return json.loads(lines[-1])


def verify_files(root, inventory, exact=True):
    seen = {path.relative_to(root).as_posix() for path in root.rglob("*") if path.is_file()}
    if exact and seen != set(inventory):
        raise RuntimeError("Restored file list differs from the snapshot")
    for relative, expected in inventory.items():
        if sha256_file(root / relative) != expected:
            raise RuntimeError(f"Restored content failed SHA256: {relative}")


def rehearse(source, tasks, temp):
    if not tasks or any(not re.fullmatch(r"t-\d{8}-[a-f0-9]{8}", task) for task in tasks):
        raise RuntimeError("Supply IDs of existing tasks to copy")
    input_root = temp / "inputs"
    source_state = source / "apps/server/data/agent-ops"
    if any(is_linklike(source / path) for path in ("apps", "apps/server", "apps/server/data", "apps/server/data/agent-ops", "apps/server/data/agent-ops/tasks", "apps/launcher")):
        raise RuntimeError("The input layout contains a linked directory")
    state_files = [Path(name) for name in STATE_FILES]
    for task in tasks:
        directory = Path("tasks") / task
        if is_linklike(source_state / directory):
            raise RuntimeError("The input task directory is linked")
        state_files.append(directory / "task.json")
        state_files.extend(directory / name for name in ("events.jsonl", "result.md") if (source_state / directory / name).is_file())
    inventory = {}
    for path in state_files:
        relative = Path("agent-ops") / path
        inventory[relative.as_posix()] = copy_stable(source_state / path, input_root / relative)
    registry = Path("configuration/service-endpoints.json")
    inventory[registry.as_posix()] = copy_stable(source / registry.name, input_root / registry)
    build = import_build(source / "apps/launcher/dist", input_root / "launcher")
    inventory.update({"launcher/" + key: digest for key, digest in build.items()})
    bundle = snapshot(input_root, temp / "bundle")

    active = temp / "active"
    run(sys.executable, "-B", DEPLOY, "restore", bundle, "--staging-root", active)
    verify_files(active, inventory)
    check_launcher(active / "launcher")
    before = check_api(active, tasks)
    verify_files(active, inventory, exact=False)  # The local test session creates its own signing key.

    # Simulate a publication that leaves both application files and state inconsistent.
    (active / "launcher" / "index.html").unlink()
    (active / "agent-ops" / "goals.json").write_text("[]", encoding="utf-8")
    try:
        check_launcher(active / "launcher")
    except RuntimeError as exc:
        failure = str(exc)
    else:
        raise AssertionError("The acceptance probe passed after the injected failure")

    restored = temp / "verified-rollback"
    run(sys.executable, "-B", DEPLOY, "restore", bundle, "--staging-root", restored)
    verify_files(restored, inventory)
    active.rename(temp / "failed")
    restored.rename(active)
    check_launcher(active / "launcher")
    after = check_api(active, tasks)
    verify_files(active, inventory, exact=False)
    if before != after:
        raise RuntimeError("Workshop API behavior differs after rollback")
    return {
        "bundleSha256": sha256_file(bundle),
        "bundleVerified": True,
        "components": sorted(path.name for path in input_root.iterdir()),
        "filesVerified": len(inventory),
        "copiedTasks": len(tasks),
        "injectedFailure": failure,
        "before": before,
        "after": after,
        "rollbackVerified": True,
        "scope": "launcher files, service registry copy and selected AgentOps data with the isolated API",
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--task", action="append", required=True)
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="workshop-rehearsal-") as location:
        result = rehearse(args.source.resolve(strict=True), args.task, Path(location))
    with args.evidence.open("x", encoding="utf-8") as proof:
        json.dump(result, proof, ensure_ascii=False, indent=2)
    print(f"Evidence: {args.evidence}")


if __name__ == "__main__":
    main()
