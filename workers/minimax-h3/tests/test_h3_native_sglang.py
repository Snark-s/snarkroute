import unittest
from types import SimpleNamespace
from app.backends.h3_native_sglang import KEY, refine_native_schedule, refine_prepared_stage
from app.backends.h3_native_refinement import shift_sigma

class SGLangBridgeTest(unittest.TestCase):
    def setUp(self):
        self.original={m:[shift_sigma(i/9,s) for i in range(9,-1,-1)]
                       for m,s in (("video",12),("audio",3))}
    def test_preserve_knots(self):
        out=refine_native_schedule(self.original,extra_steps=4,video_shift=12,audio_shift=3)
        for m in ("video","audio"):
            self.assertEqual(len(out[m]),14)
            self.assertTrue(all(s in out[m] for s in self.original[m]))
            self.assertTrue(all(a>b for a,b in zip(out[m],out[m][1:])))
        self.assertEqual(out["video"][-1],0)
    def test_reject_mismatched_audio_grid(self):
        wrong={**self.original,"audio":self.original["video"]}
        with self.assertRaises(ValueError):
            refine_native_schedule(wrong,extra_steps=2,video_shift=12,audio_shift=3)
    def test_real_stage_abi(self):
        try:
            from sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3.stages.timestep_preparation import MiniMaxH3TimestepPreparationStage
            from sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3.time_request import minimax_h3_time_shift_sigmas
        except ImportError as exc:
            self.skipTest(str(exc))
        import torch
        actual={m:minimax_h3_time_shift_sigmas(num_steps=20,shift_scale=s)
                for m,s in (("video",12.),("audio",3.))}
        batch=SimpleNamespace(extra={KEY:actual},sigmas=None,timesteps=None)
        refine_prepared_stage(MiniMaxH3TimestepPreparationStage,batch,extra_steps=3,video_shift=12.,audio_shift=3.)
        self.assertEqual(len(batch.sigmas),len(actual["video"])+3)
        self.assertEqual(len(batch.timesteps),len(batch.sigmas)-1)
        torch.testing.assert_close(batch.timesteps,torch.tensor([1.-v for v in batch.sigmas[:-1]]))
        self.assertTrue(all(v in batch.sigmas for v in actual["video"]))

if __name__=="__main__": unittest.main()
