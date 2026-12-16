import unittest, hashlib, tempfile, subprocess
from pathlib import Path
from artifact_transfer import Transfer, CHUNK, LIMIT, digest
from video_proxy import available, tools

class TestTransfer(unittest.TestCase):
    def setUp(self): self.t=Transfer()
    def tearDown(self): self.t.clear()
    def begin(self,b):
        return self.t.begin({"id":"a"*32,"size":len(b),"sha256":digest(b),"profile":"preview_360"})
    def test_resume_and_integrity(self):
        b=b"x"*(9*CHUNK+37)
        self.begin(b)
        with self.assertRaises(ValueError): self.t.put("a"*32,CHUNK,b[CHUNK:2*CHUNK],digest(b[CHUNK:2*CHUNK]))
        first=b[:CHUNK]
        self.t.put("a"*32,0,first,digest(first))
        self.assertEqual(self.begin(b)["offset"],CHUNK)
        self.assertEqual(self.t.put("a"*32,0,first,digest(first))["offset"],CHUNK)
        with self.assertRaises(ValueError): self.t.put("a"*32,CHUNK,first,"0"*64)
        for i in range(CHUNK,len(b),CHUNK):
            part=b[i:i+CHUNK];self.t.put("a"*32,i,part,digest(part))
        self.assertEqual(self.t.get("a"*32)["source"].read_bytes(),b)
        self.t.remove("a"*32)
        self.assertIsNone(self.t.slot)
    def test_limits_and_expiry(self):
        with self.assertRaises(ValueError): self.t.begin({"id":"a"*32,"size":LIMIT+1,"sha256":"a"*64,"profile":"preview_360"})
        self.begin(b"x"*12)
        with self.assertRaises(ValueError): self.t.begin({"id":"b"*32,"size":12,"sha256":"a"*64,"profile":"preview_360"})
        self.t.slot["touched"]-=1000
        self.t.expire()
        self.assertIsNone(self.t.slot)
    @unittest.skipUnless(available(),"FFmpeg unavailable")
    def test_large_video_run_download_once(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/"fixture.mp4"
            subprocess.run([tools()[0],"-hide_banner","-loglevel","error","-f","lavfi","-i","testsrc2=size=960x540:rate=30","-t","2","-c:v","libx264","-threads","2","-pix_fmt","yuv420p","-movflags","+faststart",str(p)],check=True,timeout=20)
            # A valid ISO BMFF free box makes the test file larger than the old limit.
            n=9*CHUNK
            b=p.read_bytes()+n.to_bytes(4,"big")+b"free"+bytes(n-8)
        self.begin(b)
        for i in range(0,len(b),CHUNK):
            part=b[i:i+CHUNK];self.t.put("a"*32,i,part,digest(part))
        state=self.t.execute("a"*32)
        self.assertEqual(state["state"],"done")
        self.assertEqual(self.t.execute("a"*32),state)
        self.assertFalse(self.t.slot["source"].exists())
        out=b"".join(self.t.download("a"*32,i) for i in range(0,state["result"]["size"],CHUNK))
        self.assertEqual(digest(out),state["result"]["sha256"])
        self.assertEqual(state["result"]["metadata"]["width"],640)
