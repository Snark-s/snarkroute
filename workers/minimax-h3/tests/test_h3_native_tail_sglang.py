import unittest
from types import SimpleNamespace
import torch
from app.backends.h3_native_tail_sglang import STATE,SIGMAS,prepare_tail_state,run_tail_pass
from sglang.multimodal_gen.runtime.pipelines_core.stages.model_specific_stages.minimax_h3.packed_tokens import minimax_h3_unpatchify_video_tokens

class NativeTailTest(unittest.TestCase):
    def setUp(self):
        v=torch.arange(1*24*3*4*6,dtype=torch.float32).reshape(1,24,3,4,6)/100
        a=torch.arange(2*32*5,dtype=torch.float32).reshape(2,32,5)/100
        self.state={"latent_t":3,"latent_h":4,"latent_w":6,"audio_t":5,
                    "initial_video_rows":torch.zeros(18,96),"initial_audio_rows":torch.zeros(10,32)}
        self.sigmas={"video":[1.,0.],"audio":[1.,0.]}
        self.batch=SimpleNamespace(extra={STATE:self.state,SIGMAS:self.sigmas},latents=v,
                    audio_latents=a,sigmas=[1.,0.],timesteps=torch.tensor([0.]))
    def test_native_rows(self):
        state,s=prepare_tail_state(self.batch.latents,self.batch.audio_latents,self.state,
                        seed=3,steps=4,strength=.2)
        self.assertEqual(len(s["video"]),5)
        self.assertEqual(s["video"][-1],0.)
        v=minimax_h3_unpatchify_video_tokens(state["initial_video_rows"],
                    latent_shape=(3,2,3,24),patch_size=(1,2,2))
        self.assertEqual(v.shape,self.batch.latents.shape)
        self.assertFalse(torch.equal(v,self.batch.latents))
        state2,_=prepare_tail_state(self.batch.latents,self.batch.audio_latents,self.state,
                    seed=3,steps=4,strength=.2)
        self.assertTrue(torch.equal(state["initial_video_rows"],state2["initial_video_rows"]))
        self.assertEqual(state["initial_audio_rows"].shape,(10,32))
    def test_second_native_call_restore(self):
        v=self.batch.latents.clone();a=self.batch.audio_latents.clone()
        def loop(b):
            self.assertEqual(b.latents.shape,(18,96))
            self.assertEqual(len(b.extra[SIGMAS]["video"]),5)
            b.latents=v+1
            b.audio_latents=a+1
        run_tail_pass(self.batch,loop,steps=4,strength=.2,seed=4)
        self.assertTrue(torch.equal(self.batch.latents,v+1))
        self.assertTrue(torch.equal(self.batch.audio_latents,a))
        self.assertIs(self.batch.extra[STATE],self.state)
        self.assertIs(self.batch.extra[SIGMAS],self.sigmas)
    def test_failure_rollback(self):
        v=self.batch.latents.clone();a=self.batch.audio_latents.clone()
        def loop(b): raise RuntimeError("simulated native failure")
        with self.assertRaises(RuntimeError):
            run_tail_pass(self.batch,loop,steps=4,strength=.2,seed=4)
        self.assertTrue(torch.equal(self.batch.latents,v))
        self.assertTrue(torch.equal(self.batch.audio_latents,a))
        self.assertIs(self.batch.extra[STATE],self.state)
    def test_reject_bad_inputs(self):
        for steps,strength in ((0,.2),(4,0),(4,.8)):
            with self.assertRaises(ValueError):
                prepare_tail_state(self.batch.latents,self.batch.audio_latents,self.state,
                    seed=3,steps=steps,strength=strength)
        with self.assertRaises(ValueError):
            prepare_tail_state(self.batch.latents,self.batch.audio_latents[None],self.state,
                    seed=3,steps=4,strength=.2)
