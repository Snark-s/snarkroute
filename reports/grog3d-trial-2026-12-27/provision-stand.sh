#!/usr/bin/env bash
# Grog3D · изолированный стенд (этап 2, только после «да» владельца).
#
# Запускается НА АРЕНДОВАННОМ Linux x86_64 хосте с NVIDIA GPU (см. ОТЧЁТ-ЭТАП-1.md),
# не на компьютере Мастерской: локальная RTX 3080 Laptop 16 ГиБ меньше требуемого минимума.
# Ничего не трогает за пределами $STAND (по умолчанию /workspace/grog3d-trial).
#
#   bash provision-stand.sh            # сухой прогон: печатает план, размеры, ничего не делает
#   bash provision-stand.sh --apply    # установка (качает ~32-34 ГБ)
#
# Переменные: STAND, GROG3D_WEIGHTS, TORCH_CUDA_ARCH_LIST, MAX_JOBS, CONDA.
set -euo pipefail

REV=0522624e62ed656937bc6124c1ad338ef4ed14f0   # main на 27.12.2026, см. ОТЧЁТ-ЭТАП-1.md
REPO=https://github.com/facebookresearch/grog3d.git
WEIGHTS_REPO=facebook/grog3d
WEIGHTS_SHA=cd266d849fcde16b141d33b156cf7b60841634c9  # ревизия HF-репозитория весов
STAND=${STAND:-/workspace/grog3d-trial}
WEIGHTS=${GROG3D_WEIGHTS:-$STAND/weights}
CONDA=${CONDA:-conda}
APPLY=0
[[ "${1:-}" == "--apply" ]] && APPLY=1

log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
run() {
  if [[ $APPLY == 1 ]]; then log "RUN  $*"; "$@"; else log "DRY  $*"; fi
}

log "стенд:   $STAND"
log "веса:    $WEIGHTS  (ожидаемо 24 740 488 797 Б = 23,04 ГиБ, ревизия $WEIGHTS_SHA)"
log "ревизия: grog3d $REV"
log "режим:   $([[ $APPLY == 1 ]] && echo УСТАНОВКА || echo 'сухой прогон (ничего не делаю)')"

# 0. Железо и место: проверяем до первого байта загрузки.
if command -v nvidia-smi >/dev/null; then
  nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader | sed 's/^/[gpu] /'
  VRAM=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | head -1)
  if (( VRAM < 40000 )); then
    log "ОСТАНОВ: ${VRAM} МиБ VRAM. README требует >= 48 ГБ, docs/USAGE.md — 80 ГБ,"
    log "         README Space — >= 40 ГБ (резидентно ~28 ГБ). Этот хост не подходит."
    exit 2
  fi
else
  log "ОСТАНОВ: нет nvidia-smi"; exit 2
fi
[[ "$(uname -m)" == "x86_64" ]] || { log "ОСТАНОВ: нужен x86_64, тут $(uname -m)"; exit 2; }
FREE_GB=$(df -BG --output=avail "$(dirname "$STAND")" | tail -1 | tr -dc '0-9')
log "[disk] свободно ${FREE_GB} ГБ в $(dirname "$STAND") (нужно >= 100, рекомендуется 200)"
(( FREE_GB >= 100 )) || { log "ОСТАНОВ: мало места"; exit 2; }

# 1. Код ровно той ревизии, что в смете.
run mkdir -p "$STAND" "$WEIGHTS"
if [[ ! -d "$STAND/grog3d/.git" ]]; then
  run git clone --filter=blob:none "$REPO" "$STAND/grog3d"
fi
run git -C "$STAND/grog3d" fetch --depth 1 origin "$REV"
run git -C "$STAND/grog3d" checkout -q "$REV"
if [[ $APPLY == 1 ]]; then
  GOT=$(git -C "$STAND/grog3d" rev-parse HEAD)
  [[ "$GOT" == "$REV" ]] || { log "ОСТАНОВ: HEAD $GOT != $REV"; exit 3; }
fi

# 2. Окружение строго по environment.yml (conda, Python 3.11, torch 2.8.0 cu128, CUDA 12.8 внутри env).
run "$CONDA" env create -f "$STAND/grog3d/environment.yml" -p "$STAND/env"

# 3. Сборка компилируемых пакетов документированным install.sh (flash-attn, nvdiffrast,
#    vggt-omega, FlexGEMM, CuMesh, trellis2_cuda, два CUDA-расширения grog3d).
#    MAX_JOBS ограничиваем, чтобы сборка flash-attn не съела RAM хоста.
export MAX_JOBS=${MAX_JOBS:-$(( $(nproc) > 16 ? 16 : $(nproc) ))}
if [[ $APPLY == 1 ]]; then
  log "RUN  conda run -p $STAND/env bash install.sh (MAX_JOBS=$MAX_JOBS, ожидаю 'grog3d environment OK')"
  ( cd "$STAND/grog3d" && "$CONDA" run --no-capture-output -p "$STAND/env" bash install.sh ) | tee "$STAND/install.log"
  grep -q 'grog3d environment OK' "$STAND/install.log" || { log "ОСТАНОВ: install.sh не напечатал 'grog3d environment OK'"; exit 4; }
else
  log "DRY  conda run -p $STAND/env bash install.sh (MAX_JOBS=$MAX_JOBS)"
fi

# 4. Веса: ровно те файлы, что перечисляет grog3d/config.py (без teaser-видео репозитория).
if [[ $APPLY == 1 ]]; then
  log "RUN  загрузка весов $WEIGHTS_REPO -> $WEIGHTS"
  GROG3D_WEIGHTS="$WEIGHTS" "$CONDA" run --no-capture-output -p "$STAND/env" python - <<PY
import os
from grog3d.inference import weights
print("каталог весов:", weights.download("$WEIGHTS_REPO"))
total = sum(os.path.getsize(os.path.join(r, f))
            for r, _, fs in os.walk(weights.weights_dir()) for f in fs)
print("байт весов:", total, "=", round(total / 2**30, 2), "ГиБ")
PY
else
  log "DRY  weights.download('$WEIGHTS_REPO') -> $WEIGHTS  (23,04 ГиБ)"
fi

# 5. Тесты репозитория (GPU-тесты сами пропускаются без CUDA) — дешёвая проверка стенда.
run "$CONDA" run --no-capture-output -p "$STAND/env" pytest -q "$STAND/grog3d/tests"

# 6. Паспорт стенда: версии, которые войдут в отчёт.
if [[ $APPLY == 1 ]]; then
  "$CONDA" run -p "$STAND/env" python - > "$STAND/stand.json" <<'PY'
import json, platform, subprocess, torch, xformers
gpu = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total,driver_version",
                      "--format=csv,noheader"], capture_output=True, text=True).stdout.strip()
print(json.dumps({"python": platform.python_version(), "torch": torch.__version__,
                  "cuda": torch.version.cuda, "xformers": xformers.__version__,
                  "gpu": gpu, "capability": list(torch.cuda.get_device_capability(0))}, indent=1))
PY
  cat "$STAND/stand.json"
fi
log "готово ($([[ $APPLY == 1 ]] && echo установка || echo 'сухой прогон'))"
