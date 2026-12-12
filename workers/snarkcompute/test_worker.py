import base64, hashlib, io, json, os, struct, threading, unittest
from unittest.mock import patch
from urllib.request import Request, urlopen
from urllib.error import HTTPError
from PIL import Image
from worker import Handler, HTTPServer, run

class TestWorker(unittest.TestCase):
    def image(self):
        b=io.BytesIO()
        Image.new("RGBA",(32,16),(40,50,60,100)).save(b,"PNG")
        return base64.b64encode(b.getvalue()).decode()
    def test_resize(self):
        r=run({"op":"image_resize","data":self.image(),"width":8,"height":8,"format":"png"})
        self.assertEqual(r["metadata"],{"width":8,"height":4})
        self.assertEqual(r["sha256"],hashlib.sha256(base64.b64decode(r["data"])).hexdigest())
    def test_convert(self):
        for fmt in ("jpeg","webp","png"):
            r=run({"op":"image_convert","data":self.image(),"format":fmt})
            with Image.open(io.BytesIO(base64.b64decode(r["data"]))) as i:
                self.assertEqual(i.size,(32,16))
                self.assertEqual(i.format,fmt.upper())
    def test_mesh(self):
        a=run({"op":"mesh_box","size":[1,2,3],"format":"obj"})
        self.assertEqual(base64.b64decode(a["data"]).count(b"\nf "),12)
        b=base64.b64decode(run({"op":"mesh_box","size":[1,2,3],"format":"stl"})["data"])
        self.assertEqual(struct.unpack("<I",b[80:84])[0],12)
        self.assertEqual(len(b),684)
    def test_bad_jobs(self):
        for job in ({"op":"shell"},{"op":"mesh_box","size":[1,2,-1]},{"op":"mesh_box","size":[1,2,3],"path":"x"},{"op":"image_resize","data":self.image(),"width":99999,"height":4},{"op":"image_convert","data":"not base64"}):
            with self.assertRaises(ValueError): run(job)
    def test_http(self):
        server=HTTPServer(("127.0.0.1",0),Handler)
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        url="http://127.0.0.1:"+str(server.server_port)+"/proxy/jobs"
        def post(key=None):
            headers={"Content-Type":"application/json"}
            if key: headers["X-SnarkCompute-Key"]=key
            return urlopen(Request(url,data=json.dumps({"op":"mesh_box","size":[1,2,3]}).encode(),headers=headers),timeout=5)
        try:
            with patch.dict(os.environ,{"SNARKCOMPUTE_JOB_KEY":"test-only"}):
                with self.assertRaises(HTTPError) as e: post()
                self.assertEqual(e.exception.code,403)
                with post("test-only") as r: self.assertTrue(json.load(r)["ok"])
            with patch.dict(os.environ,{"SNARKCOMPUTE_JOB_KEY":""}):
                with self.assertRaises(HTTPError) as e: post("test-only")
                self.assertEqual(e.exception.code,403)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

if __name__=="__main__": unittest.main()
