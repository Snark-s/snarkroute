import unittest
import torch
from app.backends.h3_native_refinement import (
    paired_schedule, spatial_resize, noise_for, guided_x0, relay_bias, distance_bias, refine_video
)

class NativeRefinementTest(unittest.TestCase):
    def setUp(self):
        self.video=torch.arange(1*2*3*4*6,dtype=torch.float32).reshape(1,2,3,4,6)/100
        self.audio=torch.arange(12,dtype=torch.float32).reshape(1,2,6)
    def test_schedules(self):
        a=paired_schedule(4,.5,extra_steps=2)
        self.assertEqual(len(a),7)
        self.assertEqual(a[-1],(0.,0.))
        self.assertTrue(all(v>=s for v,s in a))
        self.assertTrue(all(v>n and s>m for (v,s),(n,m) in zip(a,a[1:])))
    def test_resize_no_temporal_mix(self):
        v=torch.stack([torch.full((1,2,4,6),float(i)) for i in range(3)],dim=2)
        out=spatial_resize(v,(8,12))
        self.assertEqual(out.shape,(1,2,3,8,12))
        torch.testing.assert_close(out[:,:,0],torch.zeros_like(out[:,:,0]))
        torch.testing.assert_close(out[:,:,2],torch.full_like(out[:,:,2],2.))
    def test_tail_tiling_audio_and_seed(self):
        target=spatial_resize(self.video,(8,12))
        initial=[]
        def predictor(x,a,sv,sa,tile):
            self.assertEqual(sa,0.)
            torch.testing.assert_close(a,self.audio)
            initial.append(x.clone())
            return tile.crop(target),None
        for tiles in (1,2,3):
            out,a=refine_video(self.video,self.audio,predictor,target_hw=(8,12),steps=3,
                  strength=.45,seed=42,tiles=tiles,overlap=2)
            torch.testing.assert_close(out,target)
            self.assertTrue(torch.equal(a,self.audio))
        self.assertTrue(torch.equal(noise_for(target,2),noise_for(target,2)))
        self.assertFalse(torch.equal(noise_for(target,2),noise_for(target,3)))
    def test_cfg(self):
        c=torch.ones(3); u=torch.zeros(3)
        torch.testing.assert_close(guided_x0(c,u,1,.9,1.1),c*.9)
        torch.testing.assert_close(guided_x0(c,u,0,.9,1.1),c*1.1)
        with self.assertRaises(ValueError): guided_x0(c,None,.5,.8,.9)
    def test_attention_bias(self):
        w=torch.tensor([[1.,0.],[.5,.5],[0.,1.]])
        r=relay_bias(torch.tensor([0,1,2]),w,torch.tensor([-1,0,1]))
        torch.testing.assert_close(r,torch.tensor([[0.,0.,-8.],[0.,-4.,-4.],[0.,-8.,0.]]))
        coords=torch.tensor([[0.,0.,0.],[1.,2.,3.]])
        d=distance_bias(coords,coords,(1.,1.,1.),.5)
        self.assertEqual(d[0,0],0.)
        self.assertEqual(d[0,1],-7.)
        self.assertTrue(torch.equal(distance_bias(coords,coords,(1.,1.,1.),0.),torch.zeros(2,2)))
    def test_cancel_and_reanchor(self):
        def p(x,a,sv,sa,tile): return torch.zeros_like(x),None
        with self.assertRaises(InterruptedError):
            refine_video(self.video,self.audio,p,target_hw=(4,6),steps=2,strength=.3,seed=1,cancelled=lambda:True)
        calls=[]
        def anchor(x,sigma):
            calls.append(sigma)
            x=x.clone();x[:,:,0]=7
            return x
        out,_=refine_video(self.video,self.audio,p,target_hw=(4,6),steps=2,strength=.3,seed=1,reanchor=anchor)
        self.assertEqual(calls[-1],0.)
        self.assertTrue(torch.equal(out[:,:,0],torch.full_like(out[:,:,0],7.)))

if __name__=="__main__": unittest.main()
