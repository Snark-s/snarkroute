import unittest, subprocess, tempfile, shutil, json
from pathlib import Path
from video_proxy import video_proxy, available, tools

@unittest.skipUnless(available(), "FFmpeg/FFprobe missing")
class TestVideoProxy(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp=tempfile.TemporaryDirectory()
        path=Path(cls.tmp.name)/"fixture.mp4"
        subprocess.run([tools()[0],"-hide_banner","-loglevel","error","-f","lavfi","-i","testsrc2=size=960x540:rate=30","-t","3","-c:v","libx264","-threads","2","-pix_fmt","yuv420p","-movflags","+faststart",str(path)],check=True,timeout=20)
        cls.data=path.read_bytes()
    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()
    def test_preview_profiles(self):
        for profile,w,h in [("preview_360",640,360),("preview_720",1280,720)]:
            data,mime,meta=video_proxy(self.data,profile)
            self.assertEqual(mime,"video/mp4")
            self.assertEqual(data[4:8],b"ftyp")
            self.assertEqual((meta["width"],meta["height"],meta["codec"],meta["fps"]),(w,h,"h264",24))
            self.assertAlmostEqual(meta["duration"],3,places=1)
            self.assertFalse(meta["audio"])
    def test_refuse_non_mp4_and_unknown_profile(self):
        for data,profile in [(b"file:///etc/passwd","preview_360"),(self.data,"arbitrary"),(b"x"*(8*1024*1024+1),"preview_360")]:
            with self.assertRaises(ValueError): video_proxy(data,profile)

if __name__=="__main__": unittest.main()
