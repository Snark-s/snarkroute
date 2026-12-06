"""Opt-in SGLang out-of-tree H3 pipeline (no installed-package edits).

SGLANG_EXTERNAL_MODEL_PACKAGE=app.backends.h3_native_sigma_extension
H3_NATIVE_SIGMA_EXTRA_STEPS=3
PYTHONPATH=<workers/minimax-h3>

Only the explicitly selected worker process is affected. No runtime registration
happens in the ordinary SnarkRoute worker. This uses the existing H3 DiT loop,
not a simulated denoiser. This is an experimental profile, not a verified GPU
capability. All ordinary H3 stages and request schema are inherited unchanged.
"""
from __future__ import annotations
import math
import os

from sglang.multimodal_gen.registry import register_pipeline
from sglang.multimodal_gen.runtime.pipelines.minimax_h3_pipeline import MiniMaxH3Pipeline
from sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3.stages.timestep_preparation import (
    MiniMaxH3TimestepPreparationStage,
)
from sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3.resolved_plan import minimax_h3_plan_from_batch
from .h3_native_sglang import KEY, refine_prepared_stage

MARKER = "snarkroute_h3_native_sigma_profile"


def profile_from_env():
    raw = os.environ.get("H3_NATIVE_SIGMA_EXTRA_STEPS", "")
    try:
        count = int(raw)
        cutoff = float(os.environ.get("H3_NATIVE_SIGMA_VIDEO_CUTOFF", "0.7"))
    except ValueError as exc:
        raise RuntimeError("Invalid H3 native sigma profile") from exc
    if not 1 <= count <= 8 or not math.isfinite(cutoff) or not 0 < cutoff <= 1:
        raise RuntimeError("Native sigma profile requires 1..8 extra steps and cutoff in (0,1]")
    return count, cutoff


def resolve_shifts(plan, model_scales):
    def scale(modality, requested, default):
        value = requested
        if value is None and model_scales is not None:
            value = model_scales.get(modality)
        if value is None:
            value = default
        if isinstance(value, bool) or not isinstance(value,(float,int)) or not math.isfinite(value) or value <= 0:
            raise ValueError("Invalid H3 flow shift")
        return float(value)
    return (scale("video",plan.flow_shift,plan.default_flow_shift),
            scale("audio",plan.audio_flow_shift,plan.default_audio_flow_shift))


class NativeSigmaStage(MiniMaxH3TimestepPreparationStage):
    def __init__(self, sigma_shift_scales=None, *, extra_steps, cutoff):
        super().__init__(sigma_shift_scales=sigma_shift_scales)
        self.extra_steps=extra_steps
        self.cutoff=cutoff

    def build_dedup_fingerprint(self,batch,server_args):
        return (*super().build_dedup_fingerprint(batch,server_args),
                MARKER,self.extra_steps,self.cutoff)

    def forward(self,batch,server_args):
        # Do not combine modified schedules with quality=high's Cache-DiT.
        sampling=getattr(batch,"sampling_params",None)
        if getattr(sampling,"quality","lossless") != "lossless":
            raise ValueError("Native Sigma Refiner requires quality=lossless")
        plan=minimax_h3_plan_from_batch(batch)
        if plan is None:
            raise ValueError("Missing native H3 request plan")
        profile=(self.extra_steps,self.cutoff)
        marker=batch.extra.get(MARKER)
        if marker is not None:
            if tuple(marker)!=profile:
                raise ValueError("Native sigma profile changed for an existing request")
            self._publish_native_timestep_state(batch)
            return batch
        if KEY in batch.extra:
            raise ValueError("Refusing to refine an externally prepared sigma schedule")
        super().forward(batch,server_args)
        v,a=resolve_shifts(plan,self.sigma_shift_scales)
        refine_prepared_stage(self,batch,extra_steps=self.extra_steps,
                              video_shift=v,audio_shift=a,video_cutoff=self.cutoff)
        batch.extra[MARKER]=profile
        return batch


class NativeSigmaPipeline(MiniMaxH3Pipeline):
    # Existing local model_index points at this name. Overwrite only inside the
    # explicitly opted-in SGLang process, keeping original sampling/config ABI.
    pipeline_name = "MiniMaxH3Pipeline"

    def add_stage(self, stage, stage_name=None):
        if type(stage) is MiniMaxH3TimestepPreparationStage:
            count,cutoff=profile_from_env()
            stage=NativeSigmaStage(stage.sigma_shift_scales,
                                   extra_steps=count,cutoff=cutoff)
        return super().add_stage(stage,stage_name)


# SGLang imports this module in each relevant process using its documented
# external-model-package hook. No package files are patched.
profile_from_env()
register_pipeline(NativeSigmaPipeline,
                  sampling_param_cls=MiniMaxH3Pipeline.sampling_params_cls,
                  pipeline_config_cls=MiniMaxH3Pipeline.pipeline_config_cls,
                  overwrite=True)
