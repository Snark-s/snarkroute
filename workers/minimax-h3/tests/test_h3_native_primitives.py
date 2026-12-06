import unittest
from app.backends.h3_native_primitives import *

class NativePrimitivesTest(unittest.TestCase):
    def test_segments(self):
        s=prompt_segments("A|B|C",9)
        self.assertEqual([(x.start,x.end) for x in s],[(0,3),(3,6),(6,9)])
        self.assertEqual(temporal_overlap_weights(s,[1,4,4]),((1.,0.,0.),(.5,.5,0.),(0.,.25,.75)))
        with self.assertRaises(ValueError): prompt_segments("A|",4)
        with self.assertRaises(ValueError): prompt_segments("A|B",4,[1,2])
    def test_cfg(self):
        self.assertAlmostEqual(cfg_at_sigma(4),.9)
        self.assertAlmostEqual(cfg_at_sigma(1.5),1.)
        self.assertAlmostEqual(cfg_at_sigma(0),1.1)
    def test_refinement(self):
        base=(3.,1.,.6,.3,0.)
        for spacing in ("linear","cosine","exponential"):
            out=refine_sigmas(base,5,spacing=spacing)
            self.assertEqual(len(out),len(base)+5)
            self.assertEqual(out[:2],base[:2])
            self.assertEqual(out[-1],0.)
            self.assertTrue(all(x in out for x in base))
            self.assertTrue(all(x>y for x,y in zip(out,out[1:])))
        self.assertEqual(refine_sigmas(base,0),base)
    def test_tiles(self):
        for size in (24,48,80):
            for n in (1,2,3,4):
                tiles=tile_intervals(size,n,4)
                weights=tile_weights(size,tiles)
                self.assertTrue(all(a%2==b%2==0 for a,b in tiles))
                for i in range(size):
                    self.assertAlmostEqual(sum(w[i] for w in weights),1.)
                for (a,b),w in zip(tiles,weights):
                    self.assertTrue(all(v==0 for v in w[:a]+w[b:]))
        with self.assertRaises(ValueError): tile_weights(8,[(0,2),(4,8)])

if __name__=="__main__": unittest.main()
