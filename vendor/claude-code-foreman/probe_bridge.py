"""Read-only, scoped JSON bridge to the pinned Foreman checker. No registry writes."""
import glob
import json
import os
import sys

sys.dont_write_bytecode = True
import foreman as fm

SUPPORTED = {"file", "grep", "nogrep", "doc", "fresh"}


def main():
    request = json.load(sys.stdin)
    root = os.path.realpath(request["workspace"])
    if not os.path.isdir(root):
        raise ValueError("workspace is not a directory")
    probe = request["probe"]
    kind, _, rest = probe.partition(":")
    if kind not in SUPPORTED:
        raise ValueError("unsupported probe; use native command/http checks for shell/network")

    def inside(path):
        if os.path.commonpath([root, os.path.realpath(path)]) != root:
            raise ValueError("probe path escapes the workspace")

    def scoped(pattern):
        if not pattern or os.path.isabs(pattern) or ":" in pattern or ".." in pattern.replace("\\", "/").split("/"):
            raise ValueError("probe paths must be relative and scoped")
        path = os.path.join(root, pattern)
        prefix = path
        while glob.has_magic(prefix):
            prefix = os.path.dirname(prefix)
        inside(prefix)
        # Reject links BEFORE the upstream recursive glob. Bound traversal, including
        # unmatched paths, so a cycle or huge directory cannot become an unbounded scan.
        if glob.has_magic(path):
            visited = 0
            for base, dirs, files in os.walk(prefix, followlinks=False):
                for name in dirs + files:
                    visited += 1
                    if visited > 5000:
                        raise ValueError("probe traversal exceeds 5000 entries; narrow the glob")
                    inside(os.path.join(base, name))
                    if os.path.islink(os.path.join(base, name)):
                        raise ValueError("links are not allowed in probe globs")
        else:
            inside(path)
        return pattern

    parts = rest.split(":", 1)
    scoped(rest if kind == "file" else parts[0])
    if kind == "fresh":
        if len(parts) != 2:
            raise ValueError("fresh requires result and source glob")
        scoped(parts[1])
    elif kind in {"grep", "nogrep", "doc"} and (len(parts) != 2 or not parts[1]):
        raise ValueError("probe requires a pattern or word")

    # Genuine upstream negative controls, independent of task data.
    fm.ROOT = os.path.dirname(os.path.abspath(__file__))
    control_ok = (fm.probe("file:__snarkroute_control_never_exists_1a19c20__") is False
                  and fm.probe("grep:foreman.py:__CONTROL_NEVER_MATCHES_7f3a__") is False
                  and fm.probe("nogrep:foreman.py:def main") is False)
    fm.ROOT = fm.PROJECT = root
    fm.CFG["allow_cmd"] = False
    value = fm.probe(probe) if control_ok else None
    # Upstream content stamp (not mtime): later checks can detect changed proof.
    item = {"probes": [probe]}
    stamp, _ = fm.stamp_of(item)
    if kind == "nogrep":
        stamp, _ = fm.stamp_of({"probes": ["file:" + parts[0]]})
    if stamp["skipped"]:
        value = None
    print(json.dumps({"value": value, "reason": fm.WHY.get(probe, "stamp-limit" if stamp["skipped"] else ""),
                      "control_ok": control_ok, "files": stamp["files"]}, ensure_ascii=True))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"value": None, "reason": str(error), "control_ok": False}))
        sys.exit(1)
