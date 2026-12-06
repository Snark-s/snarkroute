"""Select an explicit SGLang precision profile and fail closed on INT8 errors."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

PROFILES = {"bf16_offload", "kitchen_int8"}


def _quantization_value(arguments: list[str]) -> str | None:
    for index, argument in enumerate(arguments):
        if argument == "--quantization":
            if index + 1 >= len(arguments):
                raise RuntimeError("--quantization requires a value")
            return arguments[index + 1]
        if argument.startswith("--quantization="):
            return argument.partition("=")[2]
    return None


def _backend_value(arguments: list[str]) -> str | None:
    for index, argument in enumerate(arguments):
        if argument == "--backend":
            if index + 1 >= len(arguments):
                raise RuntimeError("--backend requires a value")
            return arguments[index + 1]
        if argument.startswith("--backend="):
            return argument.partition("=")[2]
    return None


def prepare_command(profile: str, arguments: list[str]) -> list[str]:
    if profile not in PROFILES:
        raise RuntimeError("H3_SGLANG_PRECISION_PROFILE must be bf16_offload or kitchen_int8")
    quantization = _quantization_value(arguments)
    backend = _backend_value(arguments)
    if profile == "kitchen_int8":
        if quantization not in {None, "kitchen_int8"}:
            raise RuntimeError(f"kitchen_int8 profile conflicts with --quantization {quantization!r}")
        if quantization is None:
            arguments = [*arguments, "--quantization", "kitchen_int8"]
        if backend not in {None, "sglang"}:
            raise RuntimeError(f"kitchen_int8 profile requires the native sglang backend, got {backend!r}")
        if backend is None:
            arguments = [*arguments, "--backend", "sglang"]
    elif quantization == "kitchen_int8":
        raise RuntimeError("--quantization kitchen_int8 requires H3_SGLANG_PRECISION_PROFILE=kitchen_int8")
    return ["sglang", "serve", *arguments]


def ensure_runtime_bin_on_path(executable: str, environment: dict[str, str]) -> None:
    """Make console scripts installed beside the active interpreter discoverable."""
    # Do not resolve the venv's Python symlink: console scripts live beside the
    # symlink in <venv>/bin, not beside its /usr/bin target.
    runtime_bin = str(Path(executable).absolute().parent)
    current_path = environment.get("PATH", "")
    if runtime_bin not in current_path.split(os.pathsep):
        environment["PATH"] = os.pathsep.join(part for part in (runtime_bin, current_path) if part)


def prepare_sigma_profile(arguments: list[str], environment: dict[str, str], app_dir: Path) -> list[str]:
    """Explicit experimental SGLang profile; ordinary launch is unchanged."""
    raw = environment.get("H3_NATIVE_SIGMA_EXTRA_STEPS")
    tail = environment.get("H3_NATIVE_TAIL_STEPS")
    if raw is None:
        if tail is not None:
            raise RuntimeError("Native tail currently requires an explicit sigma profile")
        return arguments
    import math
    try:
        count = int(raw)
        cutoff = float(environment.get("H3_NATIVE_SIGMA_VIDEO_CUTOFF", "0.7"))
    except ValueError as exc:
        raise RuntimeError("Invalid native H3 sigma profile") from exc
    if not 1 <= count <= 8 or not math.isfinite(cutoff) or not 0 < cutoff <= 1:
        raise RuntimeError("Native sigma profile requires 1..8 extra steps and cutoff in (0,1]")
    if tail is not None:
        try:
            steps = int(tail)
            strength = float(environment.get("H3_NATIVE_TAIL_STRENGTH", "0.15"))
        except ValueError as exc:
            raise RuntimeError("Invalid native H3 tail profile") from exc
        if not 1 <= steps <= 12 or not math.isfinite(strength) or not 0 < strength <= .5:
            raise RuntimeError("Native tail requires 1..12 updates and strength in (0,0.5]")
    extension = "app.backends.h3_native_sigma_extension"
    existing = environment.get("SGLANG_EXTERNAL_MODEL_PACKAGE")
    if existing not in (None, "", extension):
        raise RuntimeError("Native H3 sigma profile conflicts with another external pipeline")
    backend = _backend_value(arguments)
    if backend not in (None, "sglang"):
        raise RuntimeError("Native H3 sigma profile requires SGLang")
    if backend is None:
        arguments = [*arguments, "--backend", "sglang"]
    environment["SGLANG_EXTERNAL_MODEL_PACKAGE"] = extension
    environment["PYTHONPATH"] = os.pathsep.join(
        part for part in (str(app_dir), environment.get("PYTHONPATH", "")) if part
    )
    return arguments


def main() -> int:
    profile = os.getenv("H3_SGLANG_PRECISION_PROFILE", "bf16_offload").strip().lower()
    arguments = prepare_sigma_profile(sys.argv[1:], os.environ, Path(__file__).resolve().parents[1])
    command = prepare_command(profile, arguments)
    if profile == "kitchen_int8":
        self_test = Path(__file__).with_name("kitchen_selftest.py")
        print(
            "kitchen_int8 explicitly selected; running mandatory CUDA kernel self-test; "
            "failure will stop startup (no BF16 fallback)",
            flush=True,
        )
        subprocess.run([sys.executable, str(self_test)], check=True)
    else:
        print("BF16 offload profile explicitly selected; kitchen_int8 is disabled", flush=True)
    ensure_runtime_bin_on_path(sys.executable, os.environ)
    os.execvp(command[0], command)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
