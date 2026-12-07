"""Native SGLang H3 same-canvas tail pass, using its real packed AV DiT loop.

Opt-in experiment. Both modalities are re-noised and evolve jointly; first-pass
audio is restored for delivery. This is NOT fixed-audio conditioning, tiling,
or a resolution upscaler. No ComfyUI imports.
"""
from __future__ import annotations
import math
import torch

from .h3_native_refinement import paired_schedule
from sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3.packed_tokens import (
    minimax_h3_patchify_video_latent,
)
from sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3.constants import (
    MINIMAX_H3_DENOISE_STATE_EXTRA_KEY as STATE,
    MINIMAX_H3_SIGMAS_EXTRA_KEY as SIGMAS,
)


def validate_tail_profile(steps: int, strength: float) -> None:
    if type(steps) is not int or not 1 <= steps <= 12:
        raise ValueError("Tail requires 1..12 additional denoise updates")
    if not math.isfinite(strength) or not 0 < strength <= .5:
        raise ValueError("Tail strength must be in (0,0.5] on the shared base-flow grid")


def _cpu_f32(tensor):
    if not isinstance(tensor,torch.Tensor) or not tensor.is_floating_point():
        raise ValueError("Tail expects floating native H3 latents")
    out=tensor.detach().to(device="cpu",dtype=torch.float32)
    if not torch.isfinite(out).all():
        raise ValueError("Nonfinite native latent")
    return out


def prepare_tail_state(video, audio, original, *, seed, steps, strength,
                       video_shift=12.,audio_shift=3.):
    """Create the actual SGLang packed-row denoise input from decoded-layout latents."""
    validate_tail_profile(steps,strength)
    t,h,w,a=(int(original[k]) for k in ("latent_t","latent_h","latent_w","audio_t"))
    if min(t,h,w,a)<=0 or h%2 or w%2:
        raise ValueError("Invalid native latent geometry")
    v=_cpu_f32(video)
    au=_cpu_f32(audio)
    if v.shape != (1,24,t,h,w) or au.shape != (2,32,a):
        raise ValueError("Tail latent shape does not match the original native plan")
    sched=paired_schedule(steps,strength,video_shift=video_shift,audio_shift=audio_shift)
    sv,sa=sched[0]
    # Match native independent modality RNG and packed row ordering.
    noise_v=torch.randn(v.shape,generator=torch.Generator().manual_seed(seed),dtype=torch.float32)
    clean_a=au.permute(0,2,1).reshape(a*2,32).contiguous()
    noise_a=torch.randn(clean_a.shape,generator=torch.Generator().manual_seed(seed),dtype=torch.float32)
    state={**original,
        "initial_video_rows":minimax_h3_patchify_video_latent(torch.lerp(v,noise_v,sv),patch_size=(1,2,2)),
        "initial_audio_rows":torch.lerp(clean_a,noise_a,sa)}
    for key in ("initial_video_rows","initial_audio_rows"):
        if state[key].shape != original[key].shape:
            raise ValueError("Tail packed geometry mismatch")
    return state,{"video":[x[0] for x in sched],"audio":[x[1] for x in sched]}


@torch.no_grad()
def run_tail_pass(batch, run_native, *, steps, strength, seed, video_shift=12.,audio_shift=3.):
    """Call SGLang's native loop on a second schedule, restoring request state afterward.

    First-pass keyframe/reference extras remain intact, so the native loop
    rebuilds conditioning and positions for the same original canvas.
    """
    original_state=batch.extra[STATE]
    original_sigmas=batch.extra[SIGMAS]
    original_video,original_audio=batch.latents,batch.audio_latents
    original_batch_sigmas,original_timesteps=batch.sigmas,batch.timesteps
    state,sigmas=prepare_tail_state(original_video,original_audio,original_state,
        seed=seed,steps=steps,strength=strength,video_shift=video_shift,audio_shift=audio_shift)
    # Keep first pass audio, but don't retain its video on GPU just for rollback.
    first_video_cpu=original_video.detach().to("cpu",copy=True)
    first_device=original_video.device
    first_audio=original_audio.detach().clone()
    del original_video,original_audio
    batch.extra[STATE]=state
    batch.extra[SIGMAS]=sigmas
    batch.sigmas=list(sigmas["video"])
    batch.timesteps=torch.tensor([1.-s for s in batch.sigmas[:-1]],dtype=torch.float32)
    batch.latents=state["initial_video_rows"]
    batch.audio_latents=state["initial_audio_rows"]
    try:
        run_native(batch)
        if batch.latents.shape != first_video_cpu.shape or batch.audio_latents.shape != first_audio.shape:
            raise ValueError("Native tail output shape changed")
        if not torch.isfinite(batch.latents).all():
            raise ValueError("Nonfinite native tail video")
        # Output audio stays bit-identical to pass one. It did evolve in pass two.
        batch.audio_latents=first_audio
    except BaseException:
        batch.latents=first_video_cpu.to(first_device)
        batch.audio_latents=first_audio
        raise
    finally:
        batch.extra[STATE]=original_state
        batch.extra[SIGMAS]=original_sigmas
        batch.sigmas=original_batch_sigmas
        batch.timesteps=original_timesteps
