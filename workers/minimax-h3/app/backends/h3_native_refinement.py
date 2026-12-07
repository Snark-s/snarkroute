"""ComfyUI-free H3 latent refinement reference core (experimental).

No model loading, GPU admission or public API here. The native backend supplies a
predict_x0 callback, native packed token positions and keyframe conditioning.
This intentionally never claims support from a backend that has no such hooks.
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Callable
import torch
import torch.nn.functional as F

from .h3_native_primitives import cfg_at_sigma, refine_sigmas, tile_intervals, tile_weights


def _sigma(value: float) -> float:
    x = float(value)
    if not math.isfinite(x) or not 0 <= x <= 1:
        raise ValueError("Flow sigma must be finite in [0, 1]")
    return x


def shift_sigma(base: float, shift: float) -> float:
    base = _sigma(base)
    if not math.isfinite(shift) or shift <= 0:
        raise ValueError("Flow shift must be finite and positive")
    return shift * base / (1 + (shift - 1) * base)


def paired_schedule(steps: int, strength: float, *, extra_steps: int = 0,
                    refinement_start: float = .25, video_shift: float = 12.,
                    audio_shift: float = 3.) -> tuple[tuple[float, float], ...]:
    """Refine ONE base-time grid, then independently shift both modalities."""
    strength = _sigma(strength)
    if not 1 <= steps <= 40 or strength == 0:
        raise ValueError("Nonzero strength and 1–40 base steps required")
    base = tuple(strength * (steps - i) / steps for i in range(steps + 1))
    base = refine_sigmas(base, extra_steps, start=refinement_start)
    return tuple((shift_sigma(t, video_shift), shift_sigma(t, audio_shift)) for t in base)


@dataclass(frozen=True)
class Tile:
    axis: int
    start: int
    end: int
    full_hw: tuple[int, int]

    @property
    def origin_yx(self) -> tuple[int, int]:
        return (self.start, 0) if self.axis == -2 else (0, self.start)

    def crop(self, tensor: torch.Tensor) -> torch.Tensor:
        return tensor.narrow(self.axis, self.start, self.end - self.start)


def spatial_resize(video: torch.Tensor, hw: tuple[int, int]) -> torch.Tensor:
    """Resize BCHTW without resampling time or mixing latent channels."""
    if video.ndim != 5 or not video.is_floating_point() or not all(x > 0 for x in video.shape):
        raise ValueError("Expected nonempty floating BCHTW video latent")
    if len(hw) != 2 or any(type(n) is not int or n <= 0 or n % 2 for n in hw):
        raise ValueError("Target latent dimensions must align to the 2x2 patch grid")
    b, c, t, h, w = video.shape
    if (h, w) == hw:
        return video.clone()
    flat = video.permute(0, 2, 1, 3, 4).reshape(b*t,c,h,w)
    out = F.interpolate(flat.float(), size=hw, mode="bilinear", align_corners=False)
    return out.reshape(b,t,c,*hw).permute(0,2,1,3,4).contiguous().to(video.dtype)


def noise_for(video: torch.Tensor, seed: int) -> torch.Tensor:
    """One deterministic full-canvas noise field, never independent per tile."""
    gen = torch.Generator(device="cpu").manual_seed(int(seed))
    return torch.randn(video.shape, generator=gen, dtype=torch.float32).to(video.device)


def guided_x0(cond: torch.Tensor, uncond: torch.Tensor | None, sigma: float,
              low: float, high: float) -> torch.Tensor:
    # H3 flow sigmas are normalized to [0,1]; do not reuse an EDM-domain threshold.
    scale = cfg_at_sigma(_sigma(sigma), low, high, start=1., end=0.)
    if uncond is None:
        if scale != 1.:
            raise ValueError("Dynamic CFG needs an unconditional model prediction")
        return cond
    if cond.shape != uncond.shape:
        raise ValueError("CFG prediction shapes differ")
    return uncond + scale * (cond - uncond)


def relay_bias(video_times: torch.Tensor, frame_prompt_weights: torch.Tensor,
               text_segment_ids: torch.Tensor, penalty: float = 8.) -> torch.Tensor:
    """Only video-query -> text-key block; global text id -1 stays visible.

    video_times are indices in the backend's resolved VAE frame-span mapping,
    not pixel frame indices. Backend supplies exact packed token ownership.
    """
    if (video_times.ndim != 1 or text_segment_ids.ndim != 1 or frame_prompt_weights.ndim != 2
            or frame_prompt_weights.shape[1] == 0 or video_times.dtype != torch.long
            or text_segment_ids.dtype != torch.long or not math.isfinite(penalty) or penalty < 0):
        raise ValueError("Invalid relay inputs")
    weights = frame_prompt_weights.to(video_times.device, torch.float32)
    ids = text_segment_ids.to(video_times.device)
    if not torch.isfinite(weights).all() or (weights < 0).any() or (weights > 1).any():
        raise ValueError("Prompt weights outside [0,1]")
    if (video_times < 0).any() or (video_times >= weights.shape[0]).any() or (ids < -1).any() or (ids >= weights.shape[1]).any():
        raise ValueError("Invalid packed text/video ownership")
    selected = weights[video_times[:, None], ids.clamp_min(0)[None, :]]
    return torch.where(ids[None, :] < 0, 0., -penalty * (1.-selected))


def distance_bias(query_coords: torch.Tensor, key_coords: torch.Tensor,
                  radius_thw: tuple[float,float,float], sigma: float,
                  *, min_sigma: float = .15, max_sigma: float = .9) -> torch.Tensor:
    """Gaussian log-attention bias for video-to-video blocks only.
    Coordinates are backend's global (t,h,w) patch positions.
    """
    sigma = _sigma(sigma)
    if (query_coords.ndim != 2 or key_coords.ndim != 2 or
        query_coords.shape[1] != 3 or key_coords.shape[1] != 3 or
        len(radius_thw)!=3 or any(not math.isfinite(r) or r <= 0 for r in radius_thw) or
        not 0 <= min_sigma < max_sigma <= 1):
        raise ValueError("Invalid distance bias geometry")
    if not (min_sigma <= sigma <= max_sigma):
        return torch.zeros((len(query_coords),len(key_coords)),device=query_coords.device,dtype=torch.float32)
    radii = torch.tensor(radius_thw,device=query_coords.device,dtype=torch.float32)
    q = query_coords.float()/radii
    k = key_coords.to(q.device, torch.float32)/radii
    if not torch.isfinite(q).all() or not torch.isfinite(k).all():
        raise ValueError("Nonfinite coordinates")
    return (-.5 * (q[:,None,:]-k[None,:,:]).square().sum(-1)).clamp_min(-80.)


# callback returns (conditional clean-video prediction, unconditional clean-video
# prediction or None); audio is fixed conditioning, never updated in refinement.
PredictX0 = Callable[[torch.Tensor, torch.Tensor, float, float, Tile], tuple[torch.Tensor, torch.Tensor | None]]


@torch.no_grad()
def refine_video(video: torch.Tensor, audio: torch.Tensor, predict_x0: PredictX0, *,
                 target_hw: tuple[int,int], steps: int, strength: float, seed: int,
                 extra_steps: int = 0, tiles: int = 1, overlap: int = 4,
                 cfg_early: float = 1., cfg_late: float = 1.,
                 reanchor: Callable[[torch.Tensor, float], torch.Tensor] | None = None,
                 cancelled: Callable[[], bool] | None = None) -> tuple[torch.Tensor,torch.Tensor]:
    """Reference rectified-flow Euler second pass, not a full H3 model adapter.
    Preserves raw audio exactly. All tiles share the same global state per step.
    Native callback must bind keyframe conditions for the resized canvas and use
    tile.origin_yx for RoPE. Optional reanchor can re-inject explicitly frozen
    video latents at the next sigma, never mutating the original input.
    """
    if audio.ndim < 2 or not audio.is_floating_point() or audio.shape[0] != video.shape[0]:
        raise ValueError("Expected paired floating video/audio latents")
    if not (0.5 <= cfg_early <= 2. and 0.5 <= cfg_late <= 2.):
        raise ValueError("CFG outside supported range")
    schedule = paired_schedule(steps, strength, extra_steps=extra_steps)
    clean = spatial_resize(video,target_hw).float()
    noise = noise_for(clean,seed)
    x = torch.lerp(clean,noise,schedule[0][0])
    del clean,noise
    axis = -1 if target_hw[1] >= target_hw[0] else -2
    size = x.shape[axis]
    intervals = tile_intervals(size,tiles,overlap)
    weights = tile_weights(size,intervals)
    tile_specs = tuple(Tile(axis,a,b,target_hw) for a,b in intervals)
    fixed_audio = audio.clone()
    if reanchor:
        x = reanchor(x,schedule[0][0])
    for (sv,sa),(nv,_) in zip(schedule,schedule[1:]):
        if cancelled and cancelled():
            raise InterruptedError("H3 native refinement cancelled")
        if sv <= 0:
            raise ValueError("Nonpositive intermediate flow sigma")
        acc = torch.zeros_like(x)
        for tile,row in zip(tile_specs,weights):
            if cancelled and cancelled():
                raise InterruptedError("H3 native refinement cancelled")
            part = tile.crop(x)
            # audio sigma is zero: fixed clean phase-1 audio.
            cond,uncond = predict_x0(part,fixed_audio,sv,0.,tile)
            if cond.shape != part.shape:
                raise ValueError("Native predictor returned incompatible tile")
            clean_tile = guided_x0(cond,uncond,sv,cfg_early,cfg_late)
            if not torch.isfinite(clean_tile).all():
                raise ValueError("Native predictor returned nonfinite values")
            w = torch.tensor(row[tile.start:tile.end],device=x.device,dtype=x.dtype)
            shape = [1]*x.ndim
            shape[axis] = len(w)
            tile.crop(acc).add_(clean_tile.float()*w.reshape(shape))
        x = (nv/sv)*x + (1.-nv/sv)*acc
        if reanchor:
            x = reanchor(x,nv)
        if x.shape != acc.shape or not torch.isfinite(x).all():
            raise ValueError("Invalid reanchored latent")
    return x.to(video.dtype),audio.clone()
