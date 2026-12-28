#!/usr/bin/env bash
set -Eeuo pipefail

# Stage 2 only. This file is deliberately not executed by the preparation stage.
# It creates the disposable stand outside the Workshop checkout.

ROOT="${NANOLIZE_STAND:-${TMPDIR:-/tmp}/snarkroute-nanolize-trial}"
REPO="$ROOT/nanolize"
RUNS="$ROOT/nanolize-runs"
SKILLS="$ROOT/test-agent-skills"
PROJECT="$ROOT/toy-code2video"
LOG="$ROOT/install-and-run.log"

case "$ROOT" in
  "$PWD"|"$PWD"/*) echo "Refusing stand inside the Workshop checkout: $ROOT" >&2; exit 2 ;;
esac
if [[ -z "${NANOLIZE_AGENT_COMMAND:-}" ]]; then
  echo 'Set NANOLIZE_AGENT_COMMAND to the explicitly approved test-agent CLI.' >&2
  exit 2
fi
if [[ -z "${NANOLIZE_TEST_API_KEY:-}" ]]; then
  echo 'Set NANOLIZE_TEST_API_KEY only in the approved disposable shell.' >&2
  exit 2
fi

mkdir -p "$ROOT" "$RUNS" "$SKILLS" "$PROJECT"
exec > >(tee -a "$LOG") 2>&1
umask 077

command -v python3 >/dev/null
command -v git >/dev/null
command -v bwrap >/dev/null
python3 - <<'PY'
import sys
assert sys.version_info >= (3, 11), sys.version
PY

python3 -m venv "$ROOT/venv"
"$ROOT/venv/bin/python" -m pip install --upgrade pip
git clone --branch main --depth 1 https://github.com/nvlabs/nanolize "$REPO"

# Copy only the two requested skills into this disposable agent skill directory.
find "$REPO" -type d \( -name 'nano-coding' -o -name 'nano-code2video' \) -print0 |
  while IFS= read -r -d '' skill; do cp -a "$skill" "$SKILLS/"; done

cat > "$PROJECT/scene.py" <<'PY'
import math
from pathlib import Path

W, H = 256, 256
out = Path('frames'); out.mkdir(exist_ok=True)
for frame in range(24):
    angle = frame * math.tau / 24
    pixels = bytearray()
    for y in range(H):
        for x in range(W):
            r = int(20 + 180 * (x / (W - 1)))
            g = int(20 + 180 * (y / (H - 1)))
            d = ((x - (W/2 + 55*math.cos(angle)))**2 +
                 (y - (H/2 + 55*math.sin(angle)))**2) ** 0.5
            if d < 18:
                r, g, b = 240, 220, 50
            else:
                b = 80
            pixels.extend((r, g, b))
    (out / f'{frame:04d}.ppm').write_bytes(
        f'P6\n{W} {H}\n255\n'.encode() + pixels)
PY
cat > "$PROJECT/render.sh" <<'SH'
#!/usr/bin/env bash
set -Eeuo pipefail
rm -rf frames
python3 scene.py
sha256sum frames/*.ppm > frame-sha256.txt
SH
chmod +x "$PROJECT/render.sh"

(
  cd "$PROJECT"
  ./render.sh
  cp frame-sha256.txt baseline.frames.sha256
)
cp "$PROJECT/scene.py" "$PROJECT/scene.original.py"

# The approved agent is invoked only inside the disposable project. Its network
# syscalls are captured; no Workshop checkout is mounted or passed as context.
export NANOLIZE_RUNS="$RUNS"
export NANOLIZE_AGENT_COMMAND NANOLIZE_TEST_API_KEY
strace -f -o "$ROOT/agent-network.strace" -e trace=network \
  env NANOLIZE_SKILLS="$SKILLS" NANOLIZE_PRODUCT=video \
  bash -lc "$NANOLIZE_AGENT_COMMAND --product video --project '$PROJECT'"

(
  cd "$PROJECT"
  ./render.sh
  cmp -s baseline.frames.sha256 frame-sha256.txt
)

echo 'Trial finished. Preserve logs and artifacts, then run nanolize stop if applicable.'
