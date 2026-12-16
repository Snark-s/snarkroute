"""Build two committed Workshop versions and exercise one update and two rollback paths offline.

Uses only the component identifiers and service mapping in the deployment manifest.
The real UI and server routes run against generated data. No service commands or live paths.
"""
import hashlib
import io
import json
import os
import re
import runpy
import shutil
import stat
import subprocess
import tempfile
import zipfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from snarkdeploy import endpoint_registry, resolved_services
from workshop_apply import ROOT, apply, inventory, rehearsal, rollback
from workshop_rehearsal import check_launcher, import_build

BASELINE = "cbaa6a85"
PROBE = ROOT / "apps/server/scripts/workshop-release-probe.ts"
SOURCES = ["apps/launcher/src", "apps/launcher/index.html", "apps/launcher/package.json",
           "apps/launcher/vite.config.ts", "apps/launcher/tsconfig.json", "apps/snarkroute/public",
           "apps/server/src", "apps/server/package.json", "apps/server/scripts/workshop-preview-agent-ops.ts",
           "scripts/launcher-frontend.mjs", "scripts/foreman-registry.mjs", "service-endpoints.json", "config/yue2.local.json",
           "tsconfig.base.json", "pnpm-lock.yaml"]
UI_ENV = {"VITE_API_BASE_URL": "http://127.0.0.1:4518", "VITE_LAUNCHER_CONTROL_PORT": "4519",
          "VITE_WORKSHOP_PREVIEW": "1"}


def git(*args):
    return subprocess.check_output(["git", "--no-optional-locks", *args], cwd=ROOT)


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def node(folder, args, **env):
    allowed = {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "NUMBER_OF_PROCESSORS"}
    isolated = {k: v for k, v in os.environ.items() if k.upper() in allowed}
    isolated.update(TMP=str(folder), TEMP=str(folder), HOME=str(folder), USERPROFILE=str(folder),
                    TSX_DISABLE_CACHE="1", NO_COLOR="1", **env)
    res = subprocess.run(["node", *args], cwd=folder, env=isolated, capture_output=True,
                         text=True, encoding="utf8", errors="replace", timeout=120)
    require(res.returncode == 0, res.stderr[-2300:] or res.stdout[-800:])
    return res.stdout.splitlines()


def export(revision, folder):
    paths = SOURCES.copy()
    for path in ("scripts/workshop-source.mjs", "scripts/workshop-source.d.mts"):
        if git("ls-tree", revision, path):
            paths.append(path)
    with zipfile.ZipFile(io.BytesIO(git("archive", "--format=zip", revision, "--", *paths))) as source:
        for member in source.infolist():
            path = Path(member.filename)
            require(not path.anchor and ".." not in path.parts and not stat.S_ISLNK(member.external_attr >> 16),
                    "Invalid release path")
            source.extract(member, folder)


def build(revision, destination):
    # An export below the app resolves the test worktree's installed packages without symlinks.
    with tempfile.TemporaryDirectory(dir=ROOT / "apps/launcher", prefix=".workshop-release-") as temporary:
        folder = Path(temporary)
        export(revision, folder)
        stamp = node(folder, ["--input-type=module", "-e",
                            "import {launcherSourceVersion} from './scripts/launcher-frontend.mjs';"
                            "console.log(await launcherSourceVersion(process.cwd(),process.env));"], **UI_ENV)[-1]
        require(re.fullmatch("[a-f0-9]{64}", stamp), "Invalid source stamp")
        node(folder / "apps/launcher", [ROOT / "apps/launcher/node_modules/vite/bin/vite.js", "build",
                                        "--logLevel", "error"], VITE_WORKSHOP_FRONTEND_BUILD=stamp, **UI_ENV)
        import_build(folder / "apps/launcher/dist", destination / "launcher")
        check_launcher(destination / "launcher")
        for relative in ("apps/server", "scripts", "config", "service-endpoints.json", "tsconfig.base.json", "pnpm-lock.yaml"):
            source = folder / relative
            target = destination / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            if source.is_dir():
                shutil.copytree(source, target, ignore=shutil.ignore_patterns("*.test.ts", "*.spec.ts"))
            else:
                shutil.copyfile(source, target)
    server = {key: value for key, value in inventory(destination).items() if not key.startswith("launcher/")}
    source_hash = hashlib.sha256(json.dumps(server, sort_keys=True).encode()).hexdigest()
    marker = {"revision": revision, "frontend": stamp, "exportSha256": source_hash}
    (destination / "release.json").write_text(json.dumps(marker), encoding="utf8")
    print("Built", revision[:12], stamp[:12], len(server), "server inputs", flush=True)
    return marker


def check_tab(browser, dist, build_id, health, guest):
    # Serve this exact exported build with its own injected health and status responses.
    # Every other route is intercepted by the existing offline dashboard harness.
    dashboard = runpy.run_path(str(ROOT / "apps/launcher/scripts/dashboard-check.py"))
    context = browser.new_context(viewport={"width": 1366, "height": 768}, service_workers="block")
    try:
        stand = dashboard["Stand"](context, dist, {"guest": guest, "owner": {"automationPolicy": {}}})
        stand.replies["/api/health"] = health
        page = context.new_page()
        page.on("pageerror", lambda err: stand.errors.append(str(err)))
        page.goto(dashboard["ORIGIN"] + "/#today")
        version = page.locator(".workshopVersions").first
        expect(version).to_contain_text(build_id[:12], timeout=15000)
        expect(version).to_contain_text("/ API 1")
        version.get_by_text("О запущенной сборке", exact=True).click()
        expect(version).to_contain_text(health["launchSource"]["revision"][:12])
        expect(version.get_by_text("Загрузить новый интерфейс")).to_have_count(0)
        require(not stand.errors and stand.calls[dashboard["VERSION"]] > 0, "UI failed: " + str(stand.errors))
    finally:
        context.close()


def probe(tree, seed=False, browser=None):
    component = tree / "snarkroute"
    build_root = component / "build"
    record = json.loads((build_root / "release.json").read_text(encoding="utf8"))
    check_launcher(build_root / "launcher")
    # Read only the exported endpoint file. No network checks, default paths or service commands.
    mapping = json.loads((component / "service-map.json").read_text(encoding="utf8"))
    _, endpoints = endpoint_registry({"variables": {"SNARKROUTE_ROOT": {"default": str(build_root)}}}, build_root / "service-endpoints.json")
    registered = resolved_services({"services": mapping}, endpoints)
    require(len(registered) == len(mapping), "Missing service mapping")
    ui = json.loads((build_root / "launcher/workshop-version.json").read_text(encoding="utf8"))
    require(ui["build"] == record["frontend"], "Wrong launcher build")
    with tempfile.TemporaryDirectory(dir=ROOT / "apps/server", prefix=".workshop-release-") as temp:
        folder = Path(temp)
        shutil.copytree(build_root, folder, dirs_exist_ok=True, ignore=shutil.ignore_patterns("launcher"))
        server = folder / "apps/server"
        shutil.copyfile(PROBE, server / "scripts" / PROBE.name)
        if not seed:
            shutil.copytree(component / "state", folder / "state")
        launch = dict(revision=record["revision"], sourceHash=record["exportSha256"], dirty=False)
        args = ["--import", "tsx", "scripts/" + PROBE.name] + (["--seed"] if seed else [])
        lines = node(server, args, SNARKROUTE_LAUNCH_SOURCE=json.dumps(launch))
        result, = [json.loads(line[6:]) for line in lines if line.startswith("PROBE=")]
        if seed:
            dest = component / "state/agent-ops"
            dest.mkdir(parents=True)
            source = folder / "state/agent-ops"
            for item in ("computer-mode.json", "goals.json"):
                shutil.copyfile(source / item, dest / item)
            for item in (source / "tasks").iterdir():
                (dest / "tasks" / item.name).mkdir(parents=True)
                for name in ("task.json", "events.jsonl"):
                    shutil.copyfile(item / name, dest / "tasks" / item.name / name)
    require(result["revision"] == record["revision"], "Wrong server revision")
    health, guest = result.pop("health"), result.pop("guest")
    if browser is not None:
        check_tab(browser, build_root / "launcher", ui["build"], health, guest)
    return {**result, "frontend": ui["build"], "serviceEntries": len(registered), "tab": browser is not None}


def exercise(active, candidate, expected, new_files, fault, browser):
    with rehearsal() as test:
        shutil.copytree(active, test / "active")
        shutil.copytree(candidate, test / "candidate")
        injected = False

        def smoke(tree):
            nonlocal injected
            if fault and (test / "previous").exists() and not injected:
                injected = True
                (tree / "snarkroute/build/launcher/index.html").write_text(
                    '<script src="/assets/missing.js"></script>', encoding="utf8")
                (tree / "personacore/fixture.json").write_text("damaged fixture", encoding="utf8")
            return probe(tree, browser=browser)

        result = apply(test, expected, new_files, smoke)
        if fault:
            require(injected and result["status"] == "rolled_back", "Failed release was not rolled back")
            restored = result["restored"]
        else:
            require(result["status"] == "applied", "No update")
            require(result["after"]["revision"] != result["before"]["revision"] and
                    result["after"]["frontend"] != result["before"]["frontend"], "Build was not replaced")
            restored = rollback(test, expected, smoke)
        require(restored == result["before"], "Probe changed after restoration")
        require(inventory(test / "active") == expected, "Whole tree mismatch")
        events = [json.loads(line)["event"] for line in (test / "changes.jsonl").read_text(encoding="utf8").splitlines()]
        return {"archive": result["archive"], "status": result["status"], "events": events,
                "restored": restored, "after": result.get("after"), "files": len(expected)}


def main():
    require(git("branch", "--show-current").strip() == b"workshop-modernization", "Wrong branch")
    baseline = git("rev-parse", BASELINE).decode().strip()
    revision = git("rev-parse", "HEAD").decode().strip()
    # Keep the dependency set fixed. Never copy a working-tree edit into a release.
    require(not git("diff", "--name-only", baseline, revision, "--", "packages", "pnpm-lock.yaml",
                    "apps/server/package.json", "apps/launcher/package.json"), "Dependencies changed")
    require(not git("status", "--porcelain", "--", *SOURCES, "packages", "scripts/workshop-source.mjs"), "Dirty build inputs")
    manifest = json.loads((ROOT / "deploy/snarkdeploy/manifest.json").read_text(encoding="utf8"))
    ids = [item["id"] for item in manifest["components"] if item.get("snapshot")]
    require(len(set(ids)) == len(ids) and all(re.fullmatch("[a-z0-9-]+", key) for key in ids), "Invalid component")
    services = {entry["id"]: entry.get("component") for entry in manifest["services"]}
    external = sorted(name for name, owner in services.items() if owner is None)
    require(external == ["ollama"], "Review the external service list")
    require((set(services.values()) - {None}).issubset(ids) and len(services) == len(manifest["services"]),
            "Service mapping incomplete")
    with rehearsal() as base:
        active, candidate = base / "initial", base / "candidate"
        for key in ids:
            directory = active / key
            directory.mkdir(parents=True)
            metadata = {"component": key, "services": [name for name, owner in services.items() if owner == key]}
            (directory / "fixture.json").write_text(json.dumps(metadata), encoding="utf8")
        mapping = [{field: item.get(field) for field in ("id", "component", "registry_service")} for item in manifest["services"]]
        (active / "snarkroute/service-map.json").write_text(json.dumps(mapping), encoding="utf8")
        old = build(baseline, active / "snarkroute/build")
        first = probe(active, seed=True)
        require(not first["blocked"], "Invalid fixture")
        task_file = next((active / "snarkroute/state/agent-ops/tasks").glob("*/task.json"))
        original = task_file.read_bytes()
        task = json.loads(original)
        task["state"] = "running"
        task_file.write_text(json.dumps(task), encoding="utf8")
        require(probe(active)["blocked"], "Active work did not block the switch")
        task_file.write_bytes(original)
        print("Initial health, queue and active-work checks passed", flush=True)
        new = build(revision, candidate)
        require(old["exportSha256"] != new["exportSha256"], "Expected a different server")
        expected, new_files = inventory(active), inventory(candidate)
        require({name.split("/")[0] for name in expected} == set(ids), "Incomplete installation")
        print("Active work blocked. Components:", len(ids), "Files:", len(expected), flush=True)
        with sync_playwright() as pw:
            chrome = os.environ.get("WORKSHOP_CHROMIUM_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
            browser = pw.chromium.launch(executable_path=chrome, args=["--disable-gpu"])
            try:
                ok = exercise(active, candidate, expected, new_files, False, browser)
                print("Healthy update and explicit rollback verified", flush=True)
                failed = exercise(active, candidate, expected, new_files, True, browser)
            finally:
                browser.close()
        print("Fault and automatic rollback verified", flush=True)
        print(json.dumps({"baseline": old, "candidate": new, "components": len(ids), "serviceMappings": len(services), "external": external,
                          "candidateFiles": len(new_files), "explicit": ok, "fault": failed}))


if __name__ == "__main__":
    main()
