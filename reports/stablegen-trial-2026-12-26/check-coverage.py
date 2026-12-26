"""Объективная предразметка контрольных ракурсов StableGen (задача t-20261226-7a0c39c9).

Критерий приёмки говорит про «не более 5% видимой площади со швами, пустыми зонами или
проекционными артефактами по экспертной разметке». Экспертную разметку это не заменяет: скрипт
считает две величины, которые можно проверить машинно, и тем самым либо подтверждает вердикт
эксперта, либо показывает расхождение.

Считается внутри маски объекта (альфа-канал рендера):
  1. empty  — доля площади, оставшейся нетекстурированной: базовый серый Blender или дыра
              (альфа есть, цвета нет).
  2. breaks — доля площади с резкими разрывами яркости, которые НЕ объясняются геометрией:
              сильный градиент цвета там, где градиент нормалей мал. Это и есть машинный
              след шва между проекциями соседних камер.

Ожидаемые файлы в папке ракурсов (их пишет scenes/render_controls.py):
  <камера>_color.png   RGBA, альфа = маска объекта
  <камера>_normal.png  нормали в экранном пространстве (необязателен; без него breaks считается
                       без вычета геометрических рёбер и помечается как завышенная оценка)

Запуск:
  python check-coverage.py --views <папка> --report coverage.json [--limit 5.0]

Нужны numpy и Pillow — они есть в окружении ComfyUI стенда.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

# Нетекстурированная поверхность Blender: базовый серый 0.8 линейно -> ~231 в sRGB; запас широкий,
# потому что студийный свет стенда его слегка меняет.
UNTEXTURED_RGB = (231, 231, 231)
UNTEXTURED_TOL = 12
COLOR_BREAK = 0.22      # скачок яркости (0..1) между соседними пикселями, считающийся разрывом
NORMAL_EDGE = 0.18      # скачок нормали, при котором разрыв объясняется геометрией


def luminance(rgb: np.ndarray) -> np.ndarray:
    return (0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]) / 255.0


def gradient(channel: np.ndarray) -> np.ndarray:
    """Максимум модуля разности с соседом по обеим осям (простой и честный аналог Собеля)."""
    dx = np.zeros_like(channel)
    dy = np.zeros_like(channel)
    dx[:, 1:] = np.abs(np.diff(channel, axis=1))
    dy[1:, :] = np.abs(np.diff(channel, axis=0))
    return np.maximum(dx, dy)


def analyse(color_path: Path, normal_path: Path | None) -> dict:
    image = Image.open(color_path).convert('RGBA')
    data = np.asarray(image).astype(np.float32)
    rgb, alpha = data[..., :3], data[..., 3]

    mask = alpha > 127.0
    visible = int(mask.sum())
    if visible == 0:
        return {'view': color_path.stem, 'error': 'маска объекта пуста: нечего мерить'}

    near_untextured = np.all(np.abs(rgb - np.array(UNTEXTURED_RGB, dtype=np.float32)) <= UNTEXTURED_TOL, axis=-1)
    hole = np.all(rgb <= 2.0, axis=-1)          # альфа есть, цвета нет — пустая зона
    empty = int((mask & (near_untextured | hole)).sum())

    lum_grad = gradient(luminance(rgb))
    breaks_mask = mask & (lum_grad > COLOR_BREAK)

    geometry_excluded = False
    if normal_path and normal_path.is_file():
        normal = np.asarray(Image.open(normal_path).convert('RGB')).astype(np.float32) / 255.0
        normal_grad = np.max(np.stack([gradient(normal[..., c]) for c in range(3)]), axis=0)
        breaks_mask = breaks_mask & (normal_grad <= NORMAL_EDGE)
        geometry_excluded = True

    breaks = int(breaks_mask.sum())
    return {
        'view': color_path.stem.replace('_color', ''),
        'visible_px': visible,
        'empty_px': empty,
        'empty_pct': round(100.0 * empty / visible, 3),
        'breaks_px': breaks,
        'breaks_pct': round(100.0 * breaks / visible, 3),
        'affected_pct': round(100.0 * int((mask & ((near_untextured | hole) | breaks_mask.astype(bool))).sum()) / visible, 3),
        'geometry_edges_excluded': geometry_excluded,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description='Объективная предразметка контрольных ракурсов StableGen.')
    parser.add_argument('--views', required=True, help='Папка с <камера>_color.png (и <камера>_normal.png)')
    parser.add_argument('--report', required=True, help='Куда записать JSON')
    parser.add_argument('--limit', type=float, default=5.0, help='Порог критерия приёмки в процентах')
    args = parser.parse_args()

    views_dir = Path(args.views)
    colors = sorted(views_dir.glob('*_color.png'))
    if not colors:
        print(f'Нет файлов *_color.png в {views_dir}', file=sys.stderr)
        return 2

    results = [analyse(path, path.with_name(path.name.replace('_color', '_normal'))) for path in colors]
    measured = [r for r in results if 'affected_pct' in r]
    worst = max((r['affected_pct'] for r in measured), default=None)
    median = float(np.median([r['affected_pct'] for r in measured])) if measured else None

    report = {
        'views_dir': str(views_dir),
        'limit_pct': args.limit,
        'views': results,
        'median_affected_pct': None if median is None else round(median, 3),
        'worst_affected_pct': worst,
        'machine_verdict': None if worst is None else ('within_limit' if worst <= args.limit else 'over_limit'),
        'note': 'Машинная предразметка. Решающей остаётся экспертная разметка двух независимых рецензентов.',
    }
    Path(args.report).write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding='utf-8')

    for r in results:
        if 'error' in r:
            print(f"{r['view']}: {r['error']}")
        else:
            print(f"{r['view']}: пусто {r['empty_pct']}%, разрывы {r['breaks_pct']}%, всего {r['affected_pct']}%")
    print(f"медиана {report['median_affected_pct']}%, худший ракурс {worst}% при пороге {args.limit}%")
    return 0 if report['machine_verdict'] == 'within_limit' else 1


if __name__ == '__main__':
    raise SystemExit(main())
