#!/usr/bin/env python3
from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from datetime import datetime
from pathlib import Path, PurePosixPath, PureWindowsPath

HERE = Path(__file__).resolve().parent
MANIFEST_PATH = HERE / "manifest.json"
CHUNK_SIZE = 8 * 1024 * 1024
SECRET_SCAN_LIMIT = 5 * 1024 * 1024
DEFAULT_PROBE_TIMEOUT = 10.0
TEXT_EXTENSIONS = {
    ".json", ".txt", ".md", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf",
    ".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".ps1", ".sh", ".bat",
    ".cmd", ".html", ".css", ".xml",
}
HIGH_CONFIDENCE_SECRET_PATTERNS = [
    re.compile(rb"pza_[A-Za-z0-9_-]{20,}"),
    re.compile(rb"ghp_[A-Za-z0-9]{20,}"),
    re.compile(rb"github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(rb"hf_[A-Za-z0-9]{20,}"),
    re.compile(rb"AIza[0-9A-Za-z_-]{20,}"),
    re.compile(rb"sk-proj-[A-Za-z0-9_-]{20,}"),
]
LITERAL_SECRET_ASSIGNMENT = re.compile(
    rb"(?i)\b(?:API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET)\b"
    rb"[\"' \t]{0,4}[:=][\"' \t]{0,4}([A-Za-z0-9._~+/-]{24,})"
)
FORBIDDEN_BUNDLE_PATHS = [
    re.compile(r"^files/personacore/config/secrets\.", re.I),
    re.compile(r"^files/personacore/data/runtime/agent/tasks/", re.I),
    re.compile(r"^files/personacore/data/runtime/harness/", re.I),
]


def load_manifest(path=MANIFEST_PATH):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def expand(value, variables):
    if not isinstance(value, str):
        return value
    env = dict(os.environ)
    env.setdefault("APPDATA", os.getenv("APPDATA", ""))
    env.setdefault("LOCALAPPDATA", os.getenv("LOCALAPPDATA", ""))
    resolved = value
    merged = {}
    for key, spec in variables.items():
        merged[key] = os.getenv(key) or spec.get("default", "")
    for _ in range(12):
        old = resolved
        for key, raw in merged.items():
            item = str(raw)
            for nested_key, nested_value in merged.items():
                item = item.replace("{{" + nested_key + "}}", str(nested_value))
            item = item.replace("{{APPDATA}}", env["APPDATA"]).replace("{{LOCALAPPDATA}}", env["LOCALAPPDATA"])
            resolved = resolved.replace("{{" + key + "}}", item)
        resolved = resolved.replace("{{APPDATA}}", env["APPDATA"]).replace("{{LOCALAPPDATA}}", env["LOCALAPPDATA"])
        if resolved == old:
            break
    return os.path.expandvars(resolved)


def run(cmd, cwd=None, check=True, timeout=None):
    if isinstance(cmd, str):
        process = subprocess.run(
            cmd, cwd=cwd, shell=True, text=True, encoding="utf-8", errors="replace",
            capture_output=True, stdin=subprocess.DEVNULL, timeout=timeout,
        )
    else:
        args = list(cmd)
        resolved = shutil.which(str(args[0])) if args else None
        if os.name == "nt" and resolved and Path(resolved).suffix.lower() in {".cmd", ".bat"}:
            command_line = subprocess.list2cmdline([resolved, *map(str, args[1:])])
            process = subprocess.run(
                command_line, cwd=cwd, shell=True, text=True, encoding="utf-8", errors="replace",
                capture_output=True, stdin=subprocess.DEVNULL, timeout=timeout,
            )
        else:
            process = subprocess.run(
                args, cwd=cwd, shell=False, text=True, encoding="utf-8", errors="replace",
                capture_output=True, stdin=subprocess.DEVNULL, timeout=timeout,
            )
    if check and process.returncode:
        raise RuntimeError((process.stderr or process.stdout or f"command failed: {cmd}").strip())
    return process


def run_probe(cmd, cwd=None, timeout=DEFAULT_PROBE_TIMEOUT):
    try:
        process = run(cmd, cwd=cwd, check=False, timeout=timeout)
    except subprocess.TimeoutExpired:
        process = subprocess.CompletedProcess(cmd, 124, "", f"probe timed out after {timeout}s")
        process.probe_timed_out = True
        process.probe_timeout = timeout
        return process
    process.probe_timed_out = False
    process.probe_timeout = timeout
    return process


def positive_timeout(value):
    try:
        timeout = float(value)
    except (TypeError, ValueError) as error:
        raise argparse.ArgumentTypeError("probe timeout must be a positive number") from error
    if timeout <= 0:
        raise argparse.ArgumentTypeError("probe timeout must be a positive number")
    return timeout


def clean_output(value):
    return (value or "").replace("\x00", "").strip()


def command_exists(name):
    return shutil.which(name) is not None


def should_exclude(rel, patterns):
    rel = str(rel).replace("\\", "/")
    parts = Path(rel).parts
    for pattern in patterns:
        if pattern in parts or fnmatch.fnmatch(rel, pattern) or fnmatch.fnmatch(Path(rel).name, pattern):
            return True
    return False


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(CHUNK_SIZE)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def is_linklike(path):
    try:
        if path.is_symlink():
            return True
        isjunction = getattr(os.path, "isjunction", None)
        return bool(isjunction and isjunction(path))
    except OSError:
        return True


def iter_files(root, excludes=None):
    root = Path(root)
    excludes = excludes or []
    for current, dirs, files in os.walk(root, topdown=True, followlinks=False):
        current_path = Path(current)
        kept_dirs = []
        for dirname in dirs:
            candidate = current_path / dirname
            rel = candidate.relative_to(root).as_posix()
            if should_exclude(rel, excludes) or is_linklike(candidate):
                continue
            kept_dirs.append(dirname)
        dirs[:] = kept_dirs
        for filename in files:
            path = current_path / filename
            rel = path.relative_to(root).as_posix()
            if should_exclude(rel, excludes) or is_linklike(path):
                continue
            yield path, rel


def write_member(zf, source, member, skipped):
    """Add one file; a file a running app keeps locked (e.g. tove.lock) is skipped and recorded.

    zipfile opens the source before it starts the entry, so a refused open leaves no partial member.
    """
    try:
        zf.write(source, member)
        return True
    except PermissionError as error:
        skipped.append({"file": str(source), "error": str(error)[:200]})
        print(f"[snapshot] skipped locked file: {source}", flush=True)
        return False


def copy_tree_into_zip(zf, src, prefix, excludes):
    src = Path(src)
    files = 0
    total_bytes = 0
    skipped = []
    for path, rel in iter_files(src, excludes):
        if not write_member(zf, path, f"{prefix}/{rel}", skipped):
            continue
        files += 1
        try:
            total_bytes += path.stat().st_size
        except OSError:
            pass
    return {"files": files, "bytes": total_bytes, **({"skipped": skipped} if skipped else {})}


def ignored_data_files(root, paths, excludes):
    """Files under listed component paths that Git ignores but a restore must bring back."""
    root = Path(root).resolve()
    found = []
    for entry in paths:
        base = (root / entry).resolve()
        if base != root and root not in base.parents:
            raise ValueError(f"snapshot path escapes component root: {entry}")
        if base.is_file():
            candidates = [base]
        elif base.is_dir():
            candidates = []
            for current, dirs, files in os.walk(base, topdown=True, followlinks=False):
                current_path = Path(current)
                # Prune excluded folders (e.g. task worktrees) instead of walking them whole.
                dirs[:] = [
                    name for name in dirs
                    if not should_exclude((current_path / name).relative_to(root).as_posix(), excludes)
                    and not is_linklike(current_path / name)
                ]
                candidates.extend(current_path / name for name in files)
        else:
            continue
        for path in candidates:
            rel = path.relative_to(root).as_posix()
            if not should_exclude(rel, excludes) and not is_linklike(path):
                found.append(rel)
    return found


def git_info(path, patch_excludes=None):
    path = Path(path)
    patch_excludes = patch_excludes or []
    if not (path / ".git").exists():
        return None
    try:
        commit = clean_output(run(["git", "rev-parse", "HEAD"], cwd=path).stdout)
    except RuntimeError:
        # A read-only backup must still work when Git rejects the repository
        # owner (for example under a sandbox account). The git-or-copy
        # component strategy can safely fall back to a filtered tree copy.
        return None
    remote = clean_output(run(["git", "remote", "get-url", "origin"], cwd=path, check=False).stdout)
    changed = run(["git", "diff", "--name-only", "HEAD", "--", "."], cwd=path, check=False).stdout.splitlines()
    included = [name for name in changed if not should_exclude(name, patch_excludes)]
    patch = run(["git", "diff", "--binary", "HEAD", "--", *included], cwd=path, check=False).stdout if included else ""
    untracked = run(["git", "ls-files", "--others", "--exclude-standard"], cwd=path, check=False).stdout.splitlines()
    branch = clean_output(run(["git", "branch", "--show-current"], cwd=path, check=False).stdout)
    return {"commit": commit, "remote": remote, "branch": branch, "patch": patch, "untracked": untracked}





def ensure_full_git_history(repo):
    repo = Path(repo)
    shallow = clean_output(
        run(["git", "rev-parse", "--is-shallow-repository"], cwd=repo).stdout
    ).lower() == "true"
    if not shallow:
        return False

    remote = clean_output(
        run(["git", "remote", "get-url", "origin"], cwd=repo, check=False).stdout
    )
    if not remote:
        raise RuntimeError(
            f"cannot create self-contained recovery bundle from shallow repo without origin: {repo}"
        )

    print(f"[snapshot] unshallow git history: {repo}", flush=True)
    result = run(
        ["git", "fetch", "--no-recurse-submodules", "--unshallow", "--tags", "origin"],
        cwd=repo,
        check=False,
    )
    if result.returncode:
        fallback = run(
            ["git", "fetch", "--no-recurse-submodules", "--depth=2147483647", "--tags", "origin"],
            cwd=repo,
            check=False,
        )
        if fallback.returncode:
            detail = fallback.stderr or fallback.stdout or result.stderr or result.stdout
            raise RuntimeError(
                f"failed to unshallow {repo}: {clean_output(detail)}"
            )

    still_shallow = clean_output(
        run(["git", "rev-parse", "--is-shallow-repository"], cwd=repo).stdout
    ).lower() == "true"
    if still_shallow:
        raise RuntimeError(f"repository is still shallow after fetch: {repo}")
    return True


def verify_git_bundle_self_contained(bundle_path, commit, ref):
    bundle_path = Path(bundle_path)
    with tempfile.TemporaryDirectory(prefix="snark-bundle-verify-") as temp_dir:
        probe = Path(temp_dir) / "probe.git"
        run(["git", "init", "--bare", str(probe)])
        fetch_git_bundle(probe, bundle_path, ref)
        reachable = run(
            ["git", "rev-list", "--objects", commit],
            cwd=probe,
            check=False,
        )
        if reachable.returncode:
            raise RuntimeError(
                (
                    reachable.stderr
                    or reachable.stdout
                    or f"git bundle is not self-contained for commit {commit}"
                ).strip()
            )
        run(["git", "cat-file", "-e", f"{commit}^{{commit}}"], cwd=probe)


def create_git_bundle(repo, commit, destination):
    repo = Path(repo)
    destination = Path(destination)
    ensure_full_git_history(repo)
    ref = "refs/snarkdeploy/recovery"
    run(["git", "update-ref", ref, commit], cwd=repo)
    try:
        run(["git", "bundle", "create", str(destination), ref], cwd=repo)
        verify = run(["git", "bundle", "verify", str(destination)], cwd=repo, check=False)
        if verify.returncode:
            raise RuntimeError(
                (verify.stderr or verify.stdout or f"git bundle verify failed: {destination}").strip()
            )
        verify_git_bundle_self_contained(destination, commit, ref)
    finally:
        run(["git", "update-ref", "-d", ref], cwd=repo, check=False)
    return {
        "bytes": destination.stat().st_size,
        "sha256": sha256_file(destination),
        "ref": ref,
    }


def fetch_git_bundle(repo, bundle_path, ref="refs/snarkdeploy/recovery"):
    repo = Path(repo)
    bundle_path = Path(bundle_path)
    result = run(["git", "fetch", "--no-recurse-submodules", str(bundle_path), ref], cwd=repo, check=False)
    if result.returncode:
        raise RuntimeError(
            (result.stderr or result.stdout or f"git bundle fetch failed: {bundle_path}").strip()
        )


def capture_system_inventory(manifest, probe_timeout=DEFAULT_PROBE_TIMEOUT):
    variables = manifest["variables"]
    result = {
        "captured_at": datetime.now().isoformat(timespec="seconds"),
        "computer": platform.node(),
        "platform": platform.platform(),
        "python": sys.version,
        "logical_roots": {key: expand("{{" + key + "}}", variables) for key in variables},
        "commands": {},
        "probe_timeout_seconds": probe_timeout,
    }
    version_args = {
        "git": ["git", "--version"],
        "node": ["node", "--version"],
        "corepack": ["corepack", "--version"],
        "python": [sys.executable, "--version"],
        "uv": ["uv", "--version"],
        "ffmpeg": ["ffmpeg", "-version"],
        "wsl": ["wsl.exe", "--version"],
        "ollama": ["ollama", "--version"],
    }
    for item in manifest.get("prerequisites", []):
        cid = item["id"]
        command = item["command"]
        resolved = shutil.which(command)
        entry = {"present": bool(resolved), "path": resolved}
        args = version_args.get(cid)
        if resolved and args:
            probe = run_probe(args, timeout=probe_timeout)
            value = clean_output(probe.stdout or probe.stderr)
            if getattr(probe, "probe_timed_out", False):
                entry["probe"] = "probe timed out"
                entry["probe_timeout_seconds"] = probe_timeout
            elif value:
                entry["version"] = value.splitlines()[0]
            elif probe.returncode:
                entry["probe_error"] = clean_output(probe.stderr or probe.stdout)
        result["commands"][cid] = entry
    if command_exists("nvidia-smi"):
        probe = run_probe([
            "nvidia-smi",
            "--query-gpu=name,memory.total,memory.used,driver_version",
            "--format=csv,noheader",
        ], timeout=probe_timeout)
        result["gpu"] = "probe timed out" if getattr(probe, "probe_timed_out", False) else clean_output(probe.stdout)
        if getattr(probe, "probe_timed_out", False):
            result["gpu_probe_timeout_seconds"] = probe_timeout
    if command_exists("wsl.exe"):
        probe = run_probe(["wsl.exe", "-l", "-v"], timeout=probe_timeout)
        result["wsl_distros"] = "probe timed out" if getattr(probe, "probe_timed_out", False) else clean_output(probe.stdout or probe.stderr)
        if getattr(probe, "probe_timed_out", False):
            result["wsl_probe_timeout_seconds"] = probe_timeout
    if command_exists("npm"):
        probe = run_probe(["npm", "list", "-g", "--depth=0"], timeout=probe_timeout)
        result["npm_global"] = "probe timed out" if getattr(probe, "probe_timed_out", False) else clean_output(probe.stdout or probe.stderr)
        if getattr(probe, "probe_timed_out", False):
            result["npm_probe_timeout_seconds"] = probe_timeout
    if command_exists("ollama"):
        probe = run_probe(["ollama", "list"], timeout=probe_timeout)
        result["ollama_models"] = "probe timed out" if getattr(probe, "probe_timed_out", False) else clean_output(probe.stdout or probe.stderr)
        if getattr(probe, "probe_timed_out", False):
            result["ollama_probe_timeout_seconds"] = probe_timeout
    return result





def hash_cache_path():
    base = Path(os.getenv("LOCALAPPDATA") or tempfile.gettempdir()) / "SnarkDeploy"
    return base / "hash-cache.json"


def load_hash_cache():
    path = hash_cache_path()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except (OSError, ValueError, TypeError):
        pass
    return {}


def save_hash_cache(cache):
    path = hash_cache_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(cache, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temp.replace(path)





def hash_cache_key(path):
    key = str(Path(path).resolve())
    return key.casefold() if os.name == "nt" else key


def seed_hash_cache_from_latest_bundle(output, cache):
    output = Path(output)
    candidates = sorted(
        output.glob("snark-recovery-*.zip"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    for bundle in candidates:
        try:
            with zipfile.ZipFile(bundle, "r") as zf:
                heavy = json.loads(zf.read("heavy-inventory.json").decode("utf-8"))
        except (OSError, KeyError, ValueError, zipfile.BadZipFile):
            continue
        seeded = 0
        for inventory in heavy:
            root = Path(inventory.get("root", ""))
            for item in inventory.get("files", []):
                digest = item.get("sha256")
                if not isinstance(digest, str) or len(digest) != 64:
                    continue
                rel = item.get("path")
                if not rel:
                    continue
                key = hash_cache_key(root / rel)
                cache.setdefault(
                    key,
                    {
                        "bytes": item.get("bytes"),
                        "mtime_ns": item.get("mtime_ns"),
                        "sha256": digest,
                    },
                )
                seeded += 1
        return seeded, bundle
    return 0, None


def cached_sha256(path, stat, cache):
    path = Path(path)
    key = hash_cache_key(path)
    entry = cache.get(key)
    if (
        isinstance(entry, dict)
        and entry.get("bytes") == stat.st_size
        and entry.get("mtime_ns") == stat.st_mtime_ns
        and isinstance(entry.get("sha256"), str)
        and len(entry["sha256"]) == 64
    ):
        return entry["sha256"], True
    digest = sha256_file(path)
    cache[key] = {
        "bytes": stat.st_size,
        "mtime_ns": stat.st_mtime_ns,
        "sha256": digest,
    }
    return digest, False


def inventory_tree(spec, variables, hash_cache=None):
    root = Path(expand(spec["path"], variables))
    include = spec.get("include", ["*"])
    do_hash = bool(spec.get("hash", False))
    cache = hash_cache if hash_cache is not None else {}
    cache_hits = 0
    cache_misses = 0
    record = {
        "id": spec["id"],
        "root": str(root),
        "present": root.exists(),
        "hash": do_hash,
        "files": [],
    }
    if not root.exists():
        return record
    for path, rel in iter_files(root):
        if include and not any(fnmatch.fnmatch(rel, pattern) or fnmatch.fnmatch(path.name, pattern) for pattern in include):
            continue
        try:
            stat = path.stat()
        except OSError:
            continue
        item = {"path": rel, "bytes": stat.st_size, "mtime_ns": stat.st_mtime_ns}
        if do_hash:
            digest, hit = cached_sha256(path, stat, cache)
            item["sha256"] = digest
            if hit:
                cache_hits += 1
            else:
                cache_misses += 1
        record["files"].append(item)
    record["total_bytes"] = sum(item["bytes"] for item in record["files"])
    record["file_count"] = len(record["files"])
    if do_hash:
        record["hash_cache_hits"] = cache_hits
        record["hash_cache_misses"] = cache_misses
    return record


def capture_wsl_inventories(manifest, probe_timeout=DEFAULT_PROBE_TIMEOUT):
    records = []
    if not command_exists("wsl.exe"):
        return records
    for spec in manifest.get("wsl_inventories", []):
        distro = spec.get("distro")
        command = spec["command"]
        args = ["wsl.exe"]
        if distro:
            args += ["-d", distro]
        args += ["--", "bash", "-lc", command]
        probe = run_probe(args, timeout=probe_timeout)
        record = {
            "id": spec["id"],
            "distro": distro,
            "command": command,
            "returncode": probe.returncode,
            "output": "probe timed out" if getattr(probe, "probe_timed_out", False) else clean_output(probe.stdout or probe.stderr),
        }
        if getattr(probe, "probe_timed_out", False):
            record["error"] = "probe timed out"
            record["probe_timeout_seconds"] = probe_timeout
        records.append(record)
    return records


def secret_status(manifest):
    variables = manifest["variables"]
    items = []
    for spec in manifest.get("secret_requirements", []):
        raw_path = spec.get("path", "")
        item = {"id": spec["id"], "path": raw_path, "restore": spec.get("restore", "manual")}
        if raw_path.startswith("WSL:") or raw_path.lower().startswith("windows credential"):
            item["present"] = None
        else:
            resolved = Path(expand(raw_path, variables))
            item["path"] = str(resolved)
            item["present"] = resolved.exists()
        items.append(item)
    return items


def apply_git_patch_idempotent(target, patch, component_id):
    target = Path(target)
    apply_check = run(["git", "apply", "--check", "--binary", str(patch)], cwd=target, check=False)
    if apply_check.returncode == 0:
        run(["git", "apply", "--binary", str(patch)], cwd=target)
        return "applied"
    reverse_check = run(["git", "apply", "--reverse", "--check", "--binary", str(patch)], cwd=target, check=False)
    if reverse_check.returncode == 0:
        return "already-applied"
    detail = clean_output(apply_check.stderr or apply_check.stdout)
    raise RuntimeError(
        f"cannot apply recovery patch for {component_id}; target has incompatible local changes"
        + (f": {detail}" if detail else "")
    )


def endpoint_registry(manifest, path_override=None):
    variables = manifest['variables']
    root = Path(expand('{{SNARKROUTE_ROOT}}', variables))
    path = Path(path_override or os.getenv('SNARKROUTE_PORT_REGISTRY') or root / 'service-endpoints.json')
    registry = json.loads(path.read_text(encoding='utf-8'))
    if registry.get('schemaVersion') != 1 or registry.get('host') != '127.0.0.1':
        raise RuntimeError('Invalid authoritative service-endpoints.json')
    ports = [item.get('port') for item in registry['services'].values()]
    if any(type(port) is not int or not 1024 <= port <= 65535 for port in ports) or len(ports) != len(set(ports)):
        raise RuntimeError('Invalid or duplicated service ports')
    return path, registry


def resolved_services(manifest, registry=None):
    if registry is None:
        _, registry = endpoint_registry(manifest)
    services = []
    for service in manifest.get('services', []):
        item = dict(service)
        name = item.get('registry_service')
        if not name or name not in registry['services']:
            raise RuntimeError(f"Service {item['id']} is absent from service-endpoints.json")
        entry = registry['services'][name]
        item['endpoint'] = f"{entry['protocol']}://{registry['host']}:{entry['port']}"
        item['probe'] = {'type': entry['protocol'], 'host': registry['host'], 'port': entry['port'],
                         'path': entry.get('healthPath', ''), 'identity': entry.get('identity'),
                         'api_version': entry.get('apiVersion')}
        services.append(item)
    return services


def write_registry(manifest, registry_path=None):
    variables = manifest["variables"]
    services = []
    canonical_path, canonical = endpoint_registry(manifest, registry_path)
    for service in resolved_services(manifest, canonical):
        item = dict(service)
        for key, value in list(item.items()):
            if isinstance(value, str):
                item[key] = expand(value, variables)
        services.append(item)
    target = Path(expand("{{SNARK_REGISTRY_PATH}}", variables))
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "schema_version": 1,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "services": services,
        'source': str(canonical_path),
    }
    target.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    path_variables = {'snarkroute':'SNARKROUTE_ROOT','mixar_local':'SNARK_MIXAR_BACKEND',
                      'mixar_source':'SNARK_MIXAR_SOURCE','mixar_runtime':'SNARK_MIXAR_INSTALL','mixar_startup':None,
                      'personacore':'PERSONA_HOME','snarkbridge':'SNARKBRIDGE_ROOT','bonsai_home':'SNARK_BONSAI'}
    # Merge, never replace: `paths` also holds entries SnarkDeploy does not manage
    # (buzha, tove, factory, ...). Dropping them broke the agent-ops catalog on 08.12.2026.
    # Rewrite only entries whose resolved location actually moved (restore on a new machine).
    def same_location(old, new):
        try:
            old_path = Path(old)
            if not old_path.is_absolute():
                old_path = canonical_path.parent / old_path
            return os.path.normcase(str(old_path.resolve())) == os.path.normcase(str(Path(new).resolve()))
        except (OSError, ValueError):
            return False
    paths = dict(canonical.get('paths') or {})
    changed = False
    for name, variable in path_variables.items():
        computed = (expand('{{' + variable + '}}', variables) if variable else
                    str(Path(expand('{{SNARK_MIXAR_PROFILE}}', variables)) / 'scripts/startup'))
        if name in paths and same_location(paths[name], computed):
            continue
        paths[name] = computed
        changed = True
    if changed:
        canonical['paths'] = paths
        canonical_path.write_text(json.dumps(canonical, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    pointer = Path(os.environ['LOCALAPPDATA']) / 'SnarkDream/service-endpoints.path'
    pointer.parent.mkdir(parents=True, exist_ok=True)
    pointer.write_text(str(canonical_path.resolve()), encoding='utf-8')
    return target


def probe_tcp(host, port, timeout=0.8):
    try:
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True, None
    except OSError as error:
        return False, str(error)


class NoHealthRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def probe_http(url, timeout=1.5, identity=None, api_version=None):
    try:
        opener = urllib.request.build_opener(NoHealthRedirect())
        with opener.open(url, timeout=timeout) as response:
            if response.status != 200:
                return False, f'Unexpected HTTP {response.status}'
            if identity or api_version is not None:
                body = json.loads(response.read(1024 * 1024 + 1))
                if not isinstance(body, dict) or identity and body.get(identity['field']) != identity['value']:
                    return False, 'Service identity mismatch'
                if api_version is not None and body.get('apiVersion') != api_version:
                    return False, 'API version mismatch'
            return True, 'HTTP 200; expected service'
    except Exception as error:
        return False, str(error)


def doctor(args):
    manifest = load_manifest()
    variables = manifest["variables"]
    probe_timeout = getattr(args, "probe_timeout", DEFAULT_PROBE_TIMEOUT)
    bad = 0
    print("SnarkDeploy doctor")
    print("=" * 56)
    print("\nPrerequisites")
    for item in manifest.get("prerequisites", []):
        names = [item["command"]] + item.get("alternatives", [])
        ok = any(command_exists(name) for name in names)
        required = item.get("required", False)
        print(f"  {'OK ' if ok else ('ERR' if required else '---')} {item['id']}")
        if required and not ok:
            bad += 1
    print("\nComponents")
    for component in manifest.get("components", []):
        path = Path(expand(component["path"], variables))
        ok = path.exists()
        print(f"  {'OK ' if ok else '---'} {component['id']}: {path}")
        if component["id"] == "snarkroute" and not ok:
            bad += 1
    print("\nServices")
    for service in resolved_services(manifest):
        probe = service.get("probe", {})
        ok = False
        detail = ""
        if probe.get("type") == "tcp":
            ok, detail = probe_tcp(probe["host"], probe["port"])
        elif probe.get("type") == "http":
            base = service.get("endpoint", "").rstrip("/")
            ok, detail = probe_http(base + probe.get("path", ""), identity=probe.get('identity'), api_version=probe.get('api_version'))
        print(f"  {'UP ' if ok else 'down'} {service['id']}: {service.get('endpoint', '')} {detail or ''}".rstrip())
    print("\nSecret material")
    for item in secret_status(manifest):
        if item["present"] is True:
            state = "present (not exported)"
        elif item["present"] is False:
            state = "missing"
        else:
            state = item["restore"]
        print(f"  {item['id']}: {state}")
    if command_exists("nvidia-smi"):
        probe = run_probe([
            "nvidia-smi",
            "--query-gpu=name,memory.total,memory.used,driver_version",
            "--format=csv,noheader",
        ], timeout=probe_timeout)
        if getattr(probe, "probe_timed_out", False):
            print(f"\nGPU probe timed out after {probe_timeout}s")
        elif probe.stdout.strip():
            print("\nGPU")
            for line in probe.stdout.strip().splitlines():
                print(" ", line)
    registry = write_registry(manifest)
    print(f"\nRegistry: {registry}")
    return bad


def snapshot(args):
    manifest = load_manifest(args.manifest) if getattr(args, "manifest", None) else load_manifest()
    variables = manifest["variables"]
    excludes = manifest.get("snapshot_excludes", [])
    requested_components = set(args.components or [])
    all_components = manifest.get("components", [])
    unknown_components = requested_components - {component["id"] for component in all_components}
    if unknown_components:
        raise ValueError("Unknown snapshot component(s): " + ", ".join(sorted(unknown_components)))
    components = [component for component in all_components if not requested_components or component["id"] in requested_components]
    output = Path(args.output or ".").expanduser().resolve()
    output.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    destination = output / f"snark-recovery-{stamp}.zip"
    partial = output / f"snark-recovery-{stamp}.partial"
    probe_timeout = getattr(args, "probe_timeout", DEFAULT_PROBE_TIMEOUT)
    if requested_components:
        print("[snapshot] filtered component run: skipping system, model and WSL inventories", flush=True)
        system = {
            "captured_at": datetime.now().isoformat(timespec="seconds"),
            "skipped": True,
            "skip_reason": "component filter",
            "components": sorted(requested_components),
            "probe_timeout_seconds": probe_timeout,
        }
        heavy = []
        wsl = []
    else:
        print("[snapshot] system inventory", flush=True)
        system = capture_system_inventory(manifest, probe_timeout=probe_timeout)
        hash_cache = load_hash_cache()
        seeded, seed_bundle = seed_hash_cache_from_latest_bundle(output, hash_cache)
        if seeded:
            print(
                f"[snapshot] hash cache seeded: {seeded} entries from {seed_bundle.name}",
                flush=True,
            )
        heavy = []
        for spec in manifest.get("heavy_inventories", []):
            print(f"[snapshot] model inventory: {spec['id']}", flush=True)
            inventory = inventory_tree(spec, variables, hash_cache)
            heavy.append(inventory)
            if inventory.get("hash"):
                print(
                    f"[snapshot] hash cache {spec['id']}: "
                    f"{inventory.get('hash_cache_hits', 0)} hit(s), "
                    f"{inventory.get('hash_cache_misses', 0)} miss(es)",
                    flush=True,
                )
        save_hash_cache(hash_cache)
        print("[snapshot] WSL inventory", flush=True)
        wsl = capture_wsl_inventories(manifest, probe_timeout=probe_timeout)
    secrets = secret_status(manifest)
    state = {
        "schema_version": 2,
        "created_at": datetime.now().isoformat(timespec="seconds"),
        "bundle_name": destination.name,
        "components": [],
        "inventories": [],
        "secret_requirements": secrets,
    }
    # strict_timestamps=False: files dated before 1980 (seen in app trees) are stored as 1980-01-01
    # instead of aborting the whole snapshot.
    with zipfile.ZipFile(partial, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True,
                         strict_timestamps=False) as zf:
        for component in components:
            if not component.get("snapshot", False):
                continue
            print(f"[snapshot] component: {component['id']}", flush=True)
            path = Path(expand(component["path"], variables))
            record = {
                "id": component["id"],
                "path": str(path),
                "strategy": component["strategy"],
                "present": path.exists(),
            }
            if not path.exists():
                state["components"].append(record)
                continue
            component_excludes = excludes + component.get("snapshot_excludes", [])
            info = git_info(path, component.get("patch_excludes", [])) if component["strategy"] in ("git", "git-or-copy") else None
            if info and info.get("remote"):
                record.update({
                    "mode": "git",
                    "commit": info["commit"],
                    "remote": info["remote"],
                    "branch": info["branch"],
                })
                if component.get("embed_git_bundle", True):
                    print(f"[snapshot] git bundle: {component['id']}", flush=True)
                    with tempfile.TemporaryDirectory(prefix="snark-git-bundle-") as temp_dir:
                        bundle_path = Path(temp_dir) / f"{component['id']}.bundle"
                        bundle_meta = create_git_bundle(path, info["commit"], bundle_path)
                        bundle_member = f"git/{component['id']}/repo.bundle"
                        zf.write(bundle_path, bundle_member, compress_type=zipfile.ZIP_STORED)
                        record["git_bundle"] = {
                            "file": bundle_member,
                            **bundle_meta,
                        }
                if info["patch"]:
                    zf.writestr(f"git/{component['id']}/working.patch", info["patch"])
                copied = 0
                copied_bytes = 0
                # A Git bundle cannot carry ignored runtime data (e.g. persona memory); keep listed paths.
                ignored = ignored_data_files(path, component.get("snapshot_ignored_paths", []), component_excludes)
                record["ignored_data_files"] = len(ignored)
                skipped = []
                for rel in dict.fromkeys(info["untracked"] + ignored):
                    source = path / rel
                    if source.is_file() and not should_exclude(rel, component_excludes):
                        if not write_member(zf, source, f"git/{component['id']}/untracked/{Path(rel).as_posix()}", skipped):
                            continue
                        copied += 1
                        try:
                            copied_bytes += source.stat().st_size
                        except OSError:
                            pass
                record["untracked_files"] = copied
                record["untracked_bytes"] = copied_bytes
                if skipped:
                    record["skipped_files"] = skipped
            else:
                record["mode"] = "copy"
                record["copy_stats"] = copy_tree_into_zip(zf, path, f"files/{component['id']}", component_excludes)
            state["components"].append(record)
        inventory_specs = [] if requested_components else manifest.get("inventories", [])
        for inventory in inventory_specs:
            path = Path(expand(inventory, variables))
            if path.is_file():
                key = hashlib.sha256(str(path).encode("utf-8")).hexdigest()[:12]
                member = f"inventories/{key}-{path.name}"
                zf.write(path, member)
                state["inventories"].append({
                    "source": str(path),
                    "file": member,
                    "bytes": path.stat().st_size,
                    "sha256": sha256_file(path),
                })
        zf.writestr("state.json", json.dumps(state, ensure_ascii=False, indent=2))
        zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
        zf.writestr("system.json", json.dumps(system, ensure_ascii=False, indent=2))
        zf.writestr("heavy-inventory.json", json.dumps(heavy, ensure_ascii=False, indent=2))
        zf.writestr("wsl-inventory.json", json.dumps(wsl, ensure_ascii=False, indent=2))
        zf.writestr(
            "RESTORE.txt",
            "SnarkDeploy recovery bundle\n"
            "1. Clone/download SnarkRoute.\n"
            "2. Run deploy\\snarkdeploy\\bootstrap.ps1 -Bundle <this zip>.\n"
            "3. Re-enter secrets reported by snarkdeploy doctor.\n"
            "4. Large model weights are listed in heavy-inventory.json and model manifests; they are not duplicated here.\n",
        )
    digest = sha256_file(partial)
    sidecar = destination.with_suffix(destination.suffix + ".sha256")
    sidecar_temp = sidecar.with_suffix(sidecar.suffix + ".partial")
    sidecar_temp.write_text(f"{digest}  {destination.name}\n", encoding="ascii")
    sidecar_temp.replace(sidecar)
    partial.replace(destination)
    print(f"Bundle: {destination}")
    print(f"SHA256: {digest}")
    print(f"Sidecar: {sidecar}")
    return 0


def scan_bundle_for_secrets(zf):
    path_hits = []
    value_hits = []
    for info in zf.infolist():
        name = info.filename.replace("\\", "/")
        if any(pattern.search(name) for pattern in FORBIDDEN_BUNDLE_PATHS):
            path_hits.append(name)
        if info.file_size <= 0 or info.file_size > SECRET_SCAN_LIMIT:
            continue
        if Path(name).suffix.lower() not in TEXT_EXTENSIONS:
            continue
        try:
            data = zf.read(info)
        except Exception:
            continue
        if any(pattern.search(data) for pattern in HIGH_CONFIDENCE_SECRET_PATTERNS):
            value_hits.append(name)
            continue
        lowered = name.lower()
        if "/data/" in lowered or "/config/" in lowered:
            match = LITERAL_SECRET_ASSIGNMENT.search(data)
            if match:
                value = match.group(1).lower()
                if not value.startswith((b"process.", b"os.", b"env.", b"self.", b"config.")):
                    value_hits.append(name)
    return sorted(set(path_hits)), sorted(set(value_hits))


def validate_archive_member(name):
    # ZIP names are POSIX paths. Backslashes, drives and ADS are unsafe on Windows.
    if (not name or '\\' in name or ':' in name or '\x00' in name
            or PurePosixPath(name).is_absolute() or PureWindowsPath(name).drive
            or '..' in PurePosixPath(name).parts):
        raise RuntimeError(f'unsafe archive member: {name}')


def restore_destination(target, relative):
    validate_archive_member(relative)
    root = Path(target).resolve()
    destination = (root / relative).resolve()
    if not destination.is_relative_to(root):
        raise RuntimeError(f'archive destination escapes restore target: {relative}')
    return destination


def verify_bundle(bundle, quiet=False):
    bundle = Path(bundle).expanduser().resolve()
    if not bundle.is_file():
        raise FileNotFoundError(bundle)
    sidecar = bundle.with_suffix(bundle.suffix + ".sha256")
    expected = None
    if sidecar.is_file():
        expected = sidecar.read_text(encoding="ascii", errors="ignore").strip().split()[0].lower()
        actual = sha256_file(bundle)
        if expected != actual.lower():
            raise RuntimeError(f"SHA256 mismatch: expected {expected}, got {actual}")
    with zipfile.ZipFile(bundle, "r") as zf:
        bad_member = zf.testzip()
        if bad_member:
            raise RuntimeError(f"ZIP CRC failure: {bad_member}")
        names = zf.namelist()
        if len(names) != len(set(names)):
            raise RuntimeError('unsafe archive: duplicate members')
        for name in names:
            validate_archive_member(name)
        for required in ("state.json", "manifest.json", "system.json", "heavy-inventory.json"):
            if required not in names:
                raise RuntimeError(f"bundle is missing {required}")
        forbidden = {".env", ".env.local", ".env.production", "credentials.json", "secrets.json", "worker-token"}
        leaked = []
        for name in names:
            if Path(name).name.lower() in forbidden:
                leaked.append(name)
        if leaked:
            raise RuntimeError("bundle contains forbidden secret material: " + ", ".join(leaked[:5]))
        forbidden_paths, secret_values = scan_bundle_for_secrets(zf)
        if forbidden_paths or secret_values:
            affected = (forbidden_paths + secret_values)[:5]
            raise RuntimeError("bundle security scan failed: " + ", ".join(affected))
        state = json.loads(zf.read("state.json").decode("utf-8"))
    if not quiet:
        present = sum(1 for item in state.get("components", []) if item.get("present"))
        print(f"Bundle OK: {bundle}")
        print(f"Components present: {present}/{len(state.get('components', []))}")
        print(f"SHA256 sidecar: {'OK' if expected else 'not present'}")
    return state


def stage_copy_components(bundle, state, destination):
    """Restore a file-only bundle to a new directory without registering services."""
    destination = Path(destination).expanduser().absolute()
    if destination.exists() or destination.is_symlink() or not destination.parent.is_dir():
        raise RuntimeError("staging root must be a new directory inside an existing parent")
    records = state.get("components", [])
    if not records or any(
        not record.get("present") or record.get("mode") != "copy" or record.get("copy_stats", {}).get("skipped")
        for record in records
    ):
        raise RuntimeError("staging requires a complete bundle of copy components")
    ids = [record.get("id") for record in records]
    if any(not isinstance(name, str) or not re.fullmatch(r"[a-z][a-z0-9_-]*", name) for name in ids) or len(ids) != len(set(ids)):
        raise RuntimeError("invalid or duplicate staging component ID")
    with tempfile.TemporaryDirectory(prefix="snarkdeploy-stage-", dir=destination.parent) as temporary:
        staged = Path(temporary) / "components"
        with zipfile.ZipFile(bundle, "r") as archive:
            members = archive.namelist()
            for name, record in zip(ids, records):
                prefix = f"files/{name}/"
                target = staged / name
                target.mkdir(parents=True)
                files = [member for member in members if member.startswith(prefix) and not member.endswith("/")]
                if len(files) != record.get("copy_stats", {}).get("files"):
                    raise RuntimeError(f"staging file count mismatch for component {name}")
                for member in files:
                    output = restore_destination(target, member[len(prefix):])
                    output.parent.mkdir(parents=True, exist_ok=True)
                    with archive.open(member) as source, output.open("xb") as file:
                        shutil.copyfileobj(source, file)
        if destination.exists() or destination.is_symlink():
            raise RuntimeError("staging root appeared during restore")
        staged.rename(destination)


def restore(args):
    bundle = Path(args.bundle).expanduser().resolve()
    state = verify_bundle(bundle, quiet=True)
    if getattr(args, "staging_root", None):
        stage_copy_components(bundle, state, args.staging_root)
        print(f"Staged {len(state['components'])} components: {args.staging_root}")
        return 0
    with zipfile.ZipFile(bundle, "r") as zf:
        current = json.loads(zf.read("manifest.json").decode("utf-8"))
    variables = current["variables"]
    if args.dry_run:
        print("SnarkDeploy restore dry-run")
        for record in state.get("components", []):
            component = next((item for item in current["components"] if item["id"] == record["id"]), None)
            if not component:
                print(f"  skip unknown component: {record['id']}")
                continue
            target = Path(expand(component["path"], variables))
            print(f"  {record['id']}: {record.get('mode', 'missing')} -> {target}")
        return 0
    with zipfile.ZipFile(bundle, "r") as zf:
        for record in state.get("components", []):
            if not record.get("present"):
                continue
            component = next((item for item in current["components"] if item["id"] == record["id"]), None)
            if not component:
                continue
            target = Path(expand(component["path"], variables))
            target.parent.mkdir(parents=True, exist_ok=True)
            if record.get("mode") == "git":
                if not (target / ".git").exists():
                    if target.exists() and any(target.iterdir()):
                        raise RuntimeError(f"restore target is non-empty: {target}")
                    target.mkdir(parents=True, exist_ok=True)
                    run(["git", "init"], cwd=target)
                    run(["git", "remote", "add", "origin", record["remote"]], cwd=target)
                elif clean_output(run(["git", "remote", "get-url", "origin"], cwd=target, check=False).stdout) != record["remote"]:
                    run(["git", "remote", "set-url", "origin", record["remote"]], cwd=target)
                has_commit = run(
                    ["git", "cat-file", "-e", f"{record['commit']}^{{commit}}"],
                    cwd=target,
                    check=False,
                ).returncode == 0
                bundle_meta = record.get("git_bundle") or {}
                bundle_member = bundle_meta.get("file")
                if not has_commit and bundle_member and bundle_member in zf.namelist():
                    print(f"[restore] offline git bundle: {record['id']}", flush=True)
                    with tempfile.NamedTemporaryFile("wb", delete=False, suffix=".bundle") as temp:
                        temp.write(zf.read(bundle_member))
                        bundle_path = Path(temp.name)
                    try:
                        expected_bundle_sha = (bundle_meta.get("sha256") or "").lower()
                        if expected_bundle_sha:
                            actual_bundle_sha = sha256_file(bundle_path).lower()
                            if actual_bundle_sha != expected_bundle_sha:
                                raise RuntimeError(
                                    f"Git bundle checksum mismatch for {record['id']}: "
                                    f"expected {expected_bundle_sha}, got {actual_bundle_sha}"
                                )
                        fetch_git_bundle(
                            target,
                            bundle_path,
                            bundle_meta.get("ref", "refs/snarkdeploy/recovery"),
                        )
                    finally:
                        bundle_path.unlink(missing_ok=True)
                    has_commit = run(
                        ["git", "cat-file", "-e", f"{record['commit']}^{{commit}}"],
                        cwd=target,
                        check=False,
                    ).returncode == 0
                    if not has_commit:
                        raise RuntimeError(
                            f"Embedded Git bundle did not provide commit {record['commit']} "
                            f"for {record['id']}"
                        )
                if not has_commit:
                    if getattr(args, "offline", False):
                        raise RuntimeError(f"Offline restore lacks commit {record['commit']} for {record['id']}")
                    print(f"[restore] network git fetch: {record['id']}", flush=True)
                    fetch = run(["git", "fetch", "--depth=1", "origin", record["commit"]], cwd=target, check=False)
                    if fetch.returncode:
                        run(["git", "fetch", "origin", record["commit"]], cwd=target)
                run(["git", "checkout", "--detach", record["commit"]], cwd=target)
                patch_name = f"git/{record['id']}/working.patch"
                if patch_name in zf.namelist():
                    with tempfile.NamedTemporaryFile("wb", delete=False, suffix=".patch") as temp:
                        temp.write(zf.read(patch_name))
                        patch = temp.name
                    try:
                        apply_git_patch_idempotent(target, patch, record["id"])
                    finally:
                        os.unlink(patch)
                prefix = f"git/{record['id']}/untracked/"
                for name in zf.namelist():
                    if name.startswith(prefix) and not name.endswith("/"):
                        rel = name[len(prefix):]
                        destination = restore_destination(target, rel)
                        destination.parent.mkdir(parents=True, exist_ok=True)
                        with zf.open(name) as source, open(destination, "wb") as output:
                            shutil.copyfileobj(source, output)
            else:
                prefix = f"files/{record['id']}/"
                target.mkdir(parents=True, exist_ok=True)
                for name in zf.namelist():
                    if name.startswith(prefix) and not name.endswith("/"):
                        rel = name[len(prefix):]
                        destination = restore_destination(target, rel)
                        destination.parent.mkdir(parents=True, exist_ok=True)
                        with zf.open(name) as source, open(destination, "wb") as output:
                            shutil.copyfileobj(source, output)
    registry = write_registry(current, registry_path=Path(expand('{{SNARKROUTE_ROOT}}', variables)) / 'service-endpoints.json')
    print(f"Restore complete. Registry: {registry}")
    return 0


def install(args):
    manifest = load_manifest()
    variables = manifest["variables"]
    if command_exists("npm"):
        for package in manifest.get("global_npm_packages", []):
            bare = package.rsplit("@", 1)[0] if package.startswith("@") else package.split("@", 1)[0]
            check = run(["npm", "list", "-g", bare, "--depth=0"], check=False)
            if check.returncode:
                print(f"[global npm] installing {package}")
                run(["npm", "install", "-g", package])
    for component in manifest.get("components", []):
        path = Path(expand(component["path"], variables))
        if component.get("remote") and not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            print(f"Cloning {component['id']} -> {path}")
            run(["git", "clone", component["remote"], str(path)])
        for command in component.get("install_commands", []):
            if path.exists():
                print(f"[{component['id']}] {command}")
                run(command, cwd=path)
    registry = write_registry(manifest)
    print(f"Install complete. Registry: {registry}")
    return 0


def main():
    parser = argparse.ArgumentParser(prog="snarkdeploy")
    sub = parser.add_subparsers(dest="command", required=True)
    doctor_parser = sub.add_parser("doctor")
    doctor_parser.add_argument("--probe-timeout", type=positive_timeout, default=DEFAULT_PROBE_TIMEOUT)
    snapshot_parser = sub.add_parser("snapshot")
    snapshot_parser.add_argument("--output", default=".")
    snapshot_parser.add_argument("--manifest", type=Path, help="use a separate snapshot manifest")
    snapshot_parser.add_argument("--component", dest="components", action="append", default=[], metavar="ID")
    snapshot_parser.add_argument("--probe-timeout", type=positive_timeout, default=DEFAULT_PROBE_TIMEOUT)
    verify_parser = sub.add_parser("verify")
    verify_parser.add_argument("bundle")
    restore_parser = sub.add_parser("restore")
    restore_parser.add_argument("bundle")
    restore_parser.add_argument("--offline", action="store_true", help="require embedded Git bundles or an existing local commit")
    restore_mode = restore_parser.add_mutually_exclusive_group()
    restore_mode.add_argument("--dry-run", action="store_true")
    restore_mode.add_argument("--staging-root", type=Path, help="extract copy components into a new directory without registering services")
    sub.add_parser("install")
    args = parser.parse_args()
    try:
        if args.command == "doctor":
            code = doctor(args)
        elif args.command == "snapshot":
            code = snapshot(args)
        elif args.command == "verify":
            verify_bundle(args.bundle)
            code = 0
        elif args.command == "restore":
            code = restore(args)
        else:
            code = install(args)
        raise SystemExit(code)
    except KeyboardInterrupt:
        raise
    except Exception as error:
        print(f"ERROR: {error}", file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
