#!/usr/bin/env bash
# Grog3D · прогон плана проверки на стенде (этап 2, только после «да» владельца).
#
# Запускается на том же арендованном хосте после provision-stand.sh --apply.
# Выполняет ТОЛЬКО документированные example.py и run.py (шаг 3 плана), снимая время,
# пиковую VRAM, размеры выходных файлов и SHA-256 сырых мешей (шаги 3, 5, 7).
#
#   bash run-plan.sh              # сухой прогон: печатает ровно те команды, что будут выполнены
#   bash run-plan.sh --apply      # прогон
#   bash run-plan.sh --apply room # только один случай
#
# Входы ждёт в $STAND/inputs (шаг 2 плана):
#   interior4/  — интерьерная сцена мастерской, 4 фото одного размера
#   interior8/  — та же сцена, 8 фото
#   pan.mp4     — короткий пролёт 10-30 с (кадры берём сами, см. CASE video16)
# Контрольные поверхности интерьера перечисляются в inputs/control-surfaces.txt
# (одна строка — одна поверхность; их доля без ручных правок — критерий приёмки).
set -euo pipefail

STAND=${STAND:-/workspace/grog3d-trial}
WEIGHTS=${GROG3D_WEIGHTS:-$STAND/weights}
CONDA=${CONDA:-conda}
OUT=$STAND/out
MEAS=$STAND/measurements
APPLY=0
[[ "${1:-}" == "--apply" ]] && { APPLY=1; shift; }
ONLY=${1:-}

py() { "$CONDA" run --no-capture-output -p "$STAND/env" "$@"; }
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }

# Пиковая VRAM: внешним наблюдателем, чтобы не трогать код проекта.
watch_vram() {  # $1 = файл
  nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits -l 1 > "$1" 2>/dev/null &
  echo $!
}

# Один случай плана: имя, затем аргументы run.py (или слово example).
case_run() {
  local name=$1; shift
  [[ -n "$ONLY" && "$ONLY" != "$name" ]] && return 0
  local dir=$OUT/$name
  if [[ $APPLY == 0 ]]; then
    if [[ "$1" == example ]]; then log "DRY  (cd grog3d && python example.py)  -> out/room"
    else log "DRY  python run.py $* --out $dir"; fi
    return 0
  fi
  mkdir -p "$dir" "$MEAS"
  local vlog=$MEAS/$name.vram.txt pid start end
  pid=$(watch_vram "$vlog")
  start=$(date +%s.%N)
  if [[ "$1" == example ]]; then
    ( cd "$STAND/grog3d" && GROG3D_WEIGHTS="$WEIGHTS" py python example.py ) 2>&1 | tee "$MEAS/$name.log"
    dir=$STAND/grog3d/out/room
  else
    ( cd "$STAND/grog3d" && GROG3D_WEIGHTS="$WEIGHTS" py python run.py "$@" --out "$dir" ) 2>&1 | tee "$MEAS/$name.log"
  fi
  end=$(date +%s.%N)
  kill "$pid" 2>/dev/null || true
  PEAK=$(sort -n "$vlog" | tail -1) NAME=$name DIR=$dir SEC=$(echo "$end - $start" | bc) \
  ARGS="$*" py python - <<'PY' | tee "$MEAS/$NAME.json"
import hashlib, json, os, subprocess, sys
name, d, sec, peak, args = (os.environ[k] for k in ("NAME", "DIR", "SEC", "PEAK", "ARGS"))
files = {}
for root, _, fs in os.walk(d):
    for f in sorted(fs):
        p = os.path.join(root, f)
        rel = os.path.relpath(p, d)
        e = {"bytes": os.path.getsize(p)}
        if f.endswith(".ply"):   # побитовая воспроизводимость сырых мешей (шаг 5 плана)
            e["sha256"] = hashlib.sha256(open(p, "rb").read()).hexdigest()
        files[rel] = e
run = os.path.join(d, "run.json")
print(json.dumps({
    "case": name, "args": args, "seconds": round(float(sec), 1),
    "peak_vram_mib": int(peak), "files": files,
    "run_json": json.load(open(run)) if os.path.exists(run) else None,
    "stand": json.load(open(os.path.join(os.environ.get("STAND", "."), "stand.json")))
             if os.path.exists(os.path.join(os.environ.get("STAND", "."), "stand.json")) else None,
}, ensure_ascii=False, indent=1))
PY
  log "$name: $(python3 -c "import json,sys;d=json.load(open('$MEAS/$name.json'));print(d['seconds'],'с, пик',d['peak_vram_mib'],'МиБ')" 2>/dev/null || echo 'см. json')"
}

log "режим: $([[ $APPLY == 1 ]] && echo ПРОГОН || echo 'сухой прогон')"

# Шаг 3 плана: документированный минимальный пример (4 вида из комплекта).
case_run room example

# Шаг 5 плана: повтор с тем же seed — сравниваем SHA-256 single.ply.
case_run room-repeat assets/example/room --seed 0 --texture --bake-kernels trellis2-cuda
case_run room-repeat2 assets/example/room --seed 0 --texture --bake-kernels trellis2-cuda

# Шаг 2+3: интерьер мастерской, 4 и 8 фото. Фильтры точек выключены — так считали
# интерьерные результаты в docs/USAGE.md.
case_run interior4 "$STAND/inputs/interior4" --seed 0 --texture --bake-kernels trellis2-cuda
case_run interior8 "$STAND/inputs/interior8" --seed 0 --texture --bake-kernels trellis2-cuda

# Эталонный бейк для сверки атласа и времени (cumesh против trellis2-cuda).
case_run interior4-cumesh "$STAND/inputs/interior4" --seed 0 --texture --bake-kernels cumesh

# Шаг 5: видео. Кадры берём той же выборкой, что демо: round(linspace(0, T-1, 16)).
if [[ $APPLY == 1 && -f "$STAND/inputs/pan.mp4" && ! -d "$STAND/inputs/video16" ]]; then
  mkdir -p "$STAND/inputs/video16"
  py python - <<'PY'
import os, cv2, numpy as np
src = os.path.join(os.environ["STAND"], "inputs", "pan.mp4")
cap = cv2.VideoCapture(src)
total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
idx = np.round(np.linspace(0, total - 1, min(16, total))).astype(int)
for n, i in enumerate(idx):
    cap.set(cv2.CAP_PROP_POS_FRAMES, int(i))
    ok, frame = cap.read()
    if ok:
        cv2.imwrite(os.path.join(os.environ["STAND"], "inputs", "video16", f"view_{n:02d}.png"), frame)
print("кадров:", len(idx), "из", total)
PY
fi
case_run video16 "$STAND/inputs/video16" --seed 0 --texture --bake-kernels trellis2-cuda

# Межкадровая устойчивость (шаг 5): те же кадры окнами по 4, сравниваем геометрию в
# check-mesh.py на стороне Мастерской.
case_run video16-w1 "$STAND/inputs/video16/view_00.png" "$STAND/inputs/video16/view_01.png" "$STAND/inputs/video16/view_02.png" "$STAND/inputs/video16/view_03.png" --seed 0
case_run video16-w2 "$STAND/inputs/video16/view_04.png" "$STAND/inputs/video16/view_05.png" "$STAND/inputs/video16/view_06.png" "$STAND/inputs/video16/view_07.png" --seed 0

if [[ $APPLY == 1 ]]; then
  log "сводка: $MEAS/*.json"
  py python - <<'PY'
import glob, json, os
rows = [json.load(open(p)) for p in sorted(glob.glob(os.path.join(os.environ["STAND"], "measurements", "*.json")))]
print(f"{'случай':22} {'с':>8} {'пик VRAM МиБ':>13}  сырые меши (sha256[:12])")
for r in rows:
    plys = ", ".join(f"{k} {v['sha256'][:12]}" for k, v in r["files"].items() if "sha256" in v)
    print(f"{r['case']:22} {r['seconds']:8.1f} {r['peak_vram_mib']:13d}  {plys}")
PY
fi
