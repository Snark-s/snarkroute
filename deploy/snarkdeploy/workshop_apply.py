"""A single offline update on a disposable Workshop tree. Never selects an installed path."""
import json
import shutil
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

from snarkdeploy import is_linklike, sha256_file
from workshop_rehearsal import DEPLOY, ROOT, run, snapshot


@contextmanager
def rehearsal():
    parent = ROOT / ".workshop-preview-data"
    parent.mkdir(exist_ok=True)
    if is_linklike(parent) or parent.resolve().parent != ROOT.resolve():
        raise RuntimeError("The disposable root cannot be redirected")
    with tempfile.TemporaryDirectory(prefix="release-", dir=parent) as directory:
        yield Path(directory)


def inventory(root):
    if is_linklike(root) or not root.is_dir():
        raise RuntimeError("Expected a regular component directory")
    files = {}
    for path in sorted(root.iterdir()):
        if is_linklike(path):
            raise RuntimeError("Links cannot be copied into a release")
        if path.is_dir():
            for name, digest in inventory(path).items():
                files[path.name + "/" + name] = digest
        elif path.is_file():
            files[path.name] = sha256_file(path)
        else:
            raise RuntimeError("Unknown component entry")
    return files


def check_root(base):
    if (not base.name.startswith("release-") or is_linklike(base)
            or base.resolve().parent != ROOT.resolve() / ".workshop-preview-data"):
        raise RuntimeError("Only an isolated Workshop rehearsal is supported")
    if any(is_linklike(path) for path in base.iterdir()):
        raise RuntimeError("Redirected staging directory")


def check(tree, expected):
    if not expected or inventory(tree) != expected:
        raise RuntimeError("File set or SHA256 changed during the rehearsal")


def ready(probe, tree):
    result = probe(tree)
    if not result or result.get("blocked") is not False:
        raise RuntimeError("Active work or incomplete queue evidence")
    return result


def record(base, event, **details):
    with (base / "changes.jsonl").open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(dict(event=event, **details)) + "\n")


def restore(base, original, probe, bundle, current=None):
    active = base / "active"
    restored = base / "restored"
    run(sys.executable, "-B", DEPLOY, "restore", bundle, "--staging-root", restored)
    check(restored, original)
    if current is not None:
        check(active, current)
    active.rename(base / "superseded")
    try:
        restored.rename(active)
        result = ready(probe, active)
        check(active, original)
    except Exception:
        # The original tree is still separate even if restoring or checking the archive fails.
        if active.exists():
            active.rename(base / "unverified")
        (base / "previous").rename(active)
        raise
    record(base, "restored", files=len(original))
    return result


def rollback(base, original, probe):
    check_root(base)
    state = json.loads((base / "applied.json").read_text(encoding="utf-8"))
    check(base / "previous", original)
    check(base / "active", state["files"])
    bundle, = (base / "bundle").glob("*.zip")
    if is_linklike(bundle) or sha256_file(bundle) != state["archive"]:
        raise RuntimeError("Archive changed after verification")
    return restore(base, original, probe, bundle, current=state["files"])


def apply(base, original, candidate, probe):
    check_root(base)
    active, release = base / "active", base / "candidate"
    staged, previous = base / "next", base / "previous"
    if any((base / entry).exists() for entry in ("previous", "next", "bundle", "applied.json")):
        raise RuntimeError("A change is already in progress or has completed")
    check(active, original)
    check(release, candidate)
    prefix = "snarkroute/build/"
    expected = {key: value for key, value in original.items() if not key.startswith(prefix)}
    expected.update({prefix + key: value for key, value in candidate.items()})
    if original == expected:
        raise RuntimeError("Candidate matches the active build")
    before = ready(probe, active)
    check(active, original)
    record(base, "preflight", files=len(original))
    bundle = snapshot(active, base / "bundle")
    archive = sha256_file(bundle)
    # Prove the archive is complete before the first switch, even for excluded or locked files.
    trial = base / "trial"
    run(sys.executable, "-B", DEPLOY, "restore", bundle, "--staging-root", trial)
    check(trial, original)
    record(base, "verified", archive=archive)
    shutil.copytree(trial, staged, ignore=lambda path, _: ["build"] if Path(path) == trial / "snarkroute" else [])
    shutil.copytree(release, staged / "snarkroute/build")
    check(staged, expected)
    check(active, original)
    active.rename(previous)
    try:
        staged.rename(active)
    except Exception:
        previous.rename(active)
        raise
    result = {"before": before, "changed": ["snarkroute"], "archive": archive, "files": len(original)}
    try:
        record(base, "activated")
        after = ready(probe, active)
        check(active, expected)
        (base / "applied.json").write_text(json.dumps({"files": expected, "archive": archive}), encoding="utf-8")
        record(base, "accepted")
        return dict(result, status="applied", after=after)
    except Exception as error:
        try:
            record(base, "failed", cause=type(error).__name__)
            if sha256_file(bundle) != archive:
                raise RuntimeError("Verified archive changed")
            recovered = restore(base, original, probe, bundle)
        except Exception:
            # Even a broken archive cannot leave a rejected build selected.
            # Do not claim a verified restore if only the retained directory survived.
            if previous.exists():
                check(previous, original)
                active.rename(base / "rejected")
                previous.rename(active)
            raise
        return dict(result, status="rolled_back", restored=recovered, failure=type(error).__name__)
