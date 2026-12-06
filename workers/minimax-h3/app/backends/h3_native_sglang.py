"""Explicit SGLang H3 sigma refinement bridge for the inspected 0.5.19 ABI.

Call in the native timestep stage before publishing its state. No monkeypatch,
runtime installation or automatic capability advertisement. Only plain base H3
without distilled/fused-head fixed schedules is supported by this prototype.
"""
from __future__ import annotations
from math import isfinite
from .h3_native_primitives import refine_sigmas
from .h3_native_refinement import shift_sigma

KEY = "minimax_h3_sigmas"


def _inverse(sigma: float, shift: float) -> float:
    return sigma / (shift + sigma * (1. - shift))


def refine_native_schedule(schedules: dict, *, extra_steps: int, video_shift: float,
                           audio_shift: float, video_cutoff: float = .7) -> dict:
    """Insert synchronized steps without changing original SGLang knots.

    The cutoff is a normalized video flow sigma, not a pixel or EDM scale.
    Native 0.5.19 uses N sigma points, whereas newer builds may use N+1;
    derive the actual original grid rather than interpreting N as evaluations.
    """
    if (not isfinite(video_shift) or video_shift<=0 or
        not isfinite(audio_shift) or audio_shift<=0 or
        not isfinite(video_cutoff) or not 0<video_cutoff<=1):
        raise ValueError("Invalid native schedule shifts or cutoff")
    video = tuple(float(s) for s in schedules["video"])
    audio = tuple(float(s) for s in schedules["audio"])
    for row in (video,audio):
        if (len(row)<2 or row[0] != 1. or row[-1] != 0. or
            any(not isfinite(s) or not 0<=s<=1 for s in row) or
            any(a<=b for a,b in zip(row,row[1:]))):
            raise ValueError("Expected descending base H3 flow sigma knots from 1 to 0")
    if len(video)!=len(audio):
        raise ValueError("Native AV schedules have unequal lengths")
    base_v=tuple(_inverse(s,video_shift) for s in video)
    base_a=tuple(_inverse(s,audio_shift) for s in audio)
    if any(abs(v-a)>2e-5 for v,a in zip(base_v,base_a)):
        raise ValueError("Native AV sigma schedules do not share a common base grid")
    new=refine_sigmas(base_v,extra_steps,start=_inverse(video_cutoff,video_shift))
    original={b:(v,a) for b,v,a in zip(base_v,video,audio)}
    pairs=[original.get(b,(shift_sigma(b,video_shift),shift_sigma(b,audio_shift))) for b in new]
    return {"video":[p[0] for p in pairs],"audio":[p[1] for p in pairs]}


def refine_prepared_stage(stage, batch, *, extra_steps: int, video_shift: float,
                          audio_shift: float, video_cutoff: float=.7):
    """Use SGLang's existing direct schedule and publish methods.

    The caller must opt into base H3 and use a separate stage/dedup identity for
    modified schedules. Do not call after native denoise-state preparation or
    with cached AdaLN/fixed-head plans. No global changes are made.
    """
    if not callable(getattr(stage,"_publish_native_timestep_state",None)):
        raise RuntimeError("Unsupported SGLang H3 timestep ABI")
    original=batch.extra.get(KEY)
    if not isinstance(original,dict):
        raise ValueError("Native stage must generate its schedule first")
    refined=refine_native_schedule(original,extra_steps=extra_steps,video_shift=video_shift,
                                  audio_shift=audio_shift,video_cutoff=video_cutoff)
    batch.extra[KEY]=refined
    try:
        stage._publish_native_timestep_state(batch)
    except Exception:
        batch.extra[KEY]=original
        stage._publish_native_timestep_state(batch)
        raise
    return batch
