import os
import unittest
from types import SimpleNamespace
from unittest.mock import patch

class NativeSigmaExtensionTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ["H3_NATIVE_SIGMA_EXTRA_STEPS"]="3"
        from app.backends import h3_native_sigma_extension as ext
        cls.ext=ext
    def make_stage(self):
        with patch("sglang.multimodal_gen.runtime.pipelines_core.stages.base.get_global_server_args",return_value=SimpleNamespace(comfyui_mode=False)):
            return self.ext.NativeSigmaStage(extra_steps=3,cutoff=.7)
    def test_registry(self):
        from sglang.multimodal_gen.registry import get_pipeline_class
        self.assertIs(get_pipeline_class("MiniMaxH3Pipeline"),self.ext.NativeSigmaPipeline)
    def test_real_forward(self):
        from sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3 import resolved_plan
        from sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3.time_request import minimax_h3_time_shift_sigmas
        plan=SimpleNamespace(flow_shift=None,audio_flow_shift=None,
                default_flow_shift=12.,default_audio_flow_shift=3.)
        stage=self.make_stage()
        batch=SimpleNamespace(extra={},num_inference_steps=20,sampling_params=SimpleNamespace(quality="lossless"))
        with patch.object(resolved_plan,"minimax_h3_plan_from_batch",return_value=plan), patch.object(self.ext,"minimax_h3_plan_from_batch",return_value=plan):
            self.assertIs(stage.forward(batch,None),batch)
            self.assertEqual(len(batch.sigmas),23)
            self.assertEqual(len(batch.timesteps),22)
            self.assertEqual(len(batch.extra[self.ext.KEY]["audio"]),23)
            self.assertTrue(all(s in batch.sigmas for s in minimax_h3_time_shift_sigmas(num_steps=20,shift_scale=12.)))
            before=batch.sigmas[:]
            stage.forward(batch,None)
            self.assertEqual(batch.sigmas,before)
            self.assertIn(self.ext.MARKER,stage.build_dedup_fingerprint(batch,None))
    def test_reject_high(self):
        stage=self.make_stage()
        batch=SimpleNamespace(extra={},sampling_params=SimpleNamespace(quality="high"))
        with self.assertRaisesRegex(ValueError,"lossless"):
            stage.forward(batch,None)
    def test_profile_validation(self):
        with patch.dict(os.environ,{"H3_NATIVE_SIGMA_EXTRA_STEPS":"99"}):
            with self.assertRaises(RuntimeError): self.ext.profile_from_env()

    def test_native_tail_stage_calls_original_loop_twice(self):
        import torch
        from app.backends.h3_native_tail_sglang import STATE,SIGMAS
        ext=self.ext
        stage=object.__new__(ext.NativeTailDenoisingStage)
        stage.tail_steps=3
        stage.tail_strength=.15
        stage.tail_scales=None
        plan=SimpleNamespace(flow_shift=None,audio_flow_shift=None,
            default_flow_shift=12.,default_audio_flow_shift=3.,seed=5)
        video=torch.zeros((1,24,2,4,4)); audio=torch.zeros((2,32,4))
        state={"latent_t":2,"latent_h":4,"latent_w":4,"audio_t":4,
               "initial_video_rows":torch.zeros((8,96)),"initial_audio_rows":torch.zeros((8,32))}
        batch=SimpleNamespace(extra={STATE:state,SIGMAS:{"video":[1.,0.],"audio":[1.,0.]}},
             latents=state["initial_video_rows"],audio_latents=state["initial_audio_rows"],
             sigmas=[1.,0.],timesteps=torch.tensor([0.]),
             sampling_params=SimpleNamespace(quality="lossless",enable_cache_dit=None))
        calls=[]
        def original(self,b,args):
            self_test.assertFalse(b.sampling_params.enable_cache_dit)
            calls.append(list(b.extra[SIGMAS]["video"]))
            b.latents=video+len(calls)
            b.audio_latents=audio+len(calls)
        self_test=self
        with patch.object(ext,"minimax_h3_plan_from_batch",return_value=plan), patch.object(ext.MiniMaxH3DenoisingStage,"_run_full_loop",original), patch.object(ext.NativeTailDenoisingStage,"log_info"):
            stage._run_full_loop(batch,SimpleNamespace(enable_torch_compile=False,enable_breakable_cuda_graph=False))
        self.assertEqual(len(calls),2)
        self.assertEqual(len(calls[1]),4)
        self.assertLess(calls[1][0],1.)
        self.assertTrue(torch.equal(batch.latents,video+2))
        self.assertTrue(torch.equal(batch.audio_latents,audio+1))
        self.assertIsNone(batch.sampling_params.enable_cache_dit)
        self.assertIs(batch.extra[STATE],state)

if __name__=="__main__": unittest.main()
