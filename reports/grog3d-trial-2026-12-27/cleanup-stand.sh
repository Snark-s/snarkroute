#!/usr/bin/env bash
# Grog3D · очистка арендованного стенда (раздел «Очистка» плана проверки).
#
#   bash cleanup-stand.sh              # сухой прогон: что именно будет удалено и сколько это
#   bash cleanup-stand.sh --apply      # удалить окружение, сборки, кэш и веса
#   KEEP_WEIGHTS=1 bash cleanup-stand.sh --apply   # оставить веса (только если это разрешено)
#
# Замеры, версии, seed и параметры (measurements/, stand.json, install.log) НЕ удаляются:
# по плану они сохраняются отдельно от удаляемых артефактов. Скопируй их к себе до аренды stop.
set -euo pipefail
STAND=${STAND:-/workspace/grog3d-trial}
APPLY=0
[[ "${1:-}" == "--apply" ]] && APPLY=1
KEEP_WEIGHTS=${KEEP_WEIGHTS:-0}

say() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
drop() {
  local path=$1
  [[ -e "$path" ]] || { say "нет: $path"; return 0; }
  local size; size=$(du -sh "$path" 2>/dev/null | cut -f1)
  if [[ $APPLY == 1 ]]; then say "удаляю $path ($size)"; rm -rf "$path"; else say "DRY удалил бы $path ($size)"; fi
}

say "стенд: $STAND"
# 1. Сохраняемое: отчётные файлы уносим в один архив рядом со стендом.
if [[ -d "$STAND/measurements" ]]; then
  if [[ $APPLY == 1 ]]; then
    tar czf "$STAND/../grog3d-measurements.tar.gz" -C "$STAND" measurements stand.json install.log 2>/dev/null || true
    say "замеры: $STAND/../grog3d-measurements.tar.gz — скачай его ДО остановки аренды"
  else
    say "DRY собрал бы $STAND/../grog3d-measurements.tar.gz (measurements, stand.json, install.log)"
  fi
fi

# 2. Специально созданное окружение, сборки, кэш, выходные артефакты.
drop "$STAND/env"
drop "$STAND/grog3d/build"
drop "$STAND/grog3d/third_party/nvdiffrast/build"
drop "$STAND/out"
drop "$HOME/.cache/pip"
drop "$HOME/.cache/torch_extensions"
drop "$HOME/.triton"

# 3. Веса: удаляются, если дальнейшее хранение не разрешено.
if [[ "$KEEP_WEIGHTS" == "1" ]]; then
  say "веса оставлены по KEEP_WEIGHTS=1 — убедись, что это разрешено лицензией и владельцем"
else
  drop "${GROG3D_WEIGHTS:-$STAND/weights}"
  drop "$HOME/.cache/grog3d"
  drop "$HOME/.cache/huggingface"
fi

# 4. Код проекта (клон целиком).
drop "$STAND/grog3d"

say "остановить саму аренду (instance stop/destroy) нужно у провайдера — скрипт этого не делает"
say "готово ($([[ $APPLY == 1 ]] && echo очистка || echo 'сухой прогон'))"
