"""Независимая проверка критерия «монтажные точки в пределах 0,25 с».

Director сам считает биты и секции (librosa + faster-whisper, app/services/audio_analysis.py).
Верить его же разметке при проверке его же плана нельзя, поэтому биты и границы секций здесь
считаются заново, из самой дорожки, и уже с ними сверяются cut-точки плана.

Запускать питоном стенда:
    venv\Scripts\python.exe check-cutpoints.py --track track.wav --plan evidence\plan-1.json \
        --out evidence\cutpoints.csv --tolerance 0.25

Выход: CSV (точка плана, ближайший акцент, дельта, попал ли в допуск) и итоговый процент.
Код возврата 0, если доля попаданий не ниже --min-share, иначе 1 — чтобы прогон можно было
проверять машинно, а не глазами.
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
from pathlib import Path

CUT_KEYS = ("cut_time", "start_time", "start", "time", "song_time", "timeline_start")


def plan_cut_points(plan: object) -> list[float]:
    """Собирает времена начала клипов из плана Director, не угадывая его схему целиком.

    Схема плана менялась между версиями, поэтому обходим дерево и берём все числовые поля с
    известными именами внутри объектов, похожих на клип (есть длительность или индекс клипа).
    """
    found: list[float] = []

    def walk(node: object) -> None:
        if isinstance(node, dict):
            looks_like_clip = any(k in node for k in ("duration", "duration_seconds", "clip_index", "frames"))
            for key in CUT_KEYS:
                value = node.get(key)
                if looks_like_clip and isinstance(value, (int, float)):
                    found.append(float(value))
                    break
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    walk(plan)
    return sorted({round(t, 4) for t in found if t >= 0})


def accents(track: Path) -> tuple[list[float], list[float]]:
    """Биты и границы секций, посчитанные независимо от Maestro."""
    import librosa
    import numpy as np

    y, sr = librosa.load(str(track), sr=None, mono=True)
    _, beat_frames = librosa.beat.beat_track(y=y, sr=sr)
    beats = librosa.frames_to_time(beat_frames, sr=sr).tolist()

    # Границы секций: агломеративная сегментация по хрома-признакам — общепринятый дешёвый
    # способ; это оценка структуры, а не разметка автора песни.
    chroma = librosa.feature.chroma_cqt(y=y, sr=sr)
    bounds = librosa.segment.agglomerative(chroma, 8)
    sections = librosa.frames_to_time(bounds, sr=sr).tolist()
    return beats, sections


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--track", required=True, type=Path)
    parser.add_argument("--plan", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--tolerance", type=float, default=0.25)
    parser.add_argument("--min-share", type=float, default=0.80)
    args = parser.parse_args()

    plan = json.loads(args.plan.read_text(encoding="utf-8"))
    cuts = plan_cut_points(plan)
    if not cuts:
        print(f"В {args.plan} не нашлось ни одной точки реза: проверь схему плана вручную.")
        return 1

    beats, sections = accents(args.track)
    targets = sorted(set(beats) | set(sections))

    rows = []
    hits = 0
    for cut in cuts:
        nearest = min(targets, key=lambda t: abs(t - cut))
        delta = cut - nearest
        kind = "секция" if any(abs(nearest - s) < 1e-6 for s in sections) else "бит"
        ok = abs(delta) <= args.tolerance
        hits += int(ok)
        rows.append({
            "cut_s": f"{cut:.3f}",
            "nearest_s": f"{nearest:.3f}",
            "kind": kind,
            "delta_s": f"{delta:+.3f}",
            "within_tolerance": "да" if ok else "нет",
        })

    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0].keys()))
        writer.writeheader()
        writer.writerows(rows)

    share = hits / len(cuts)
    print(f"точек реза: {len(cuts)}; битов: {len(beats)}; границ секций: {len(sections)}")
    print(f"в пределах {args.tolerance} с: {hits} из {len(cuts)} = {share * 100:.1f}% (порог {args.min_share * 100:.0f}%)")
    print(f"таблица: {args.out}")
    return 0 if share >= args.min_share else 1


if __name__ == "__main__":
    sys.exit(main())
