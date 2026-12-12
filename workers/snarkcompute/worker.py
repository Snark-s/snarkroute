"""Bounded CPU operations for a private ModelScope Docker Studio.
No shell, URL fetching, arbitrary paths, persistent input or account credentials.
"""
import base64
import hashlib
import hmac
import io
import json
import math
import os
import struct
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlsplit
from PIL import Image, ImageOps

MAX_BYTES = 8 * 1024 * 1024
MAX_PIXELS = 16 * 1024 * 1024
MAX_SIDE = 4096
Image.MAX_IMAGE_PIXELS = MAX_PIXELS
OPERATIONS = ("image_convert", "image_resize", "mesh_box")

def dimensions(values):
    if any(type(v) is not int or not 1 <= v <= MAX_SIDE for v in values):
        raise ValueError("Invalid image dimensions")
    return values

def binary(value):
    if not isinstance(value, str) or len(value) > (MAX_BYTES * 4 // 3 + 4):
        raise ValueError("Input size limit")
    result = base64.b64decode(value, validate=True)
    if len(result) > MAX_BYTES:
        raise ValueError("Input size limit")
    return result

def image_operation(job):
    fmt = job.get("format", "png")
    if fmt not in ("png", "jpeg", "webp"):
        raise ValueError("Unsupported output format")
    with Image.open(io.BytesIO(binary(job.get("data"))), formats=["PNG", "JPEG", "WEBP"]) as src:
        if src.width * src.height > MAX_PIXELS or getattr(src, "n_frames", 1) != 1:
            raise ValueError("Image size or animation not supported")
        image = ImageOps.exif_transpose(src).convert("RGBA")
    if job["op"] == "image_resize":
        w, h = dimensions((job.get("width"), job.get("height")))
        image.thumbnail((w, h), Image.Resampling.LANCZOS)
    if fmt == "jpeg":
        bg = Image.new("RGB", image.size, (255, 255, 255))
        bg.paste(image, mask=image.getchannel("A"))
        image = bg
    out = io.BytesIO()
    image.save(out, format=fmt.upper())
    return out.getvalue(), "image/" + fmt, {"width": image.width, "height": image.height}

def mesh_box(job):
    dims = job.get("size")
    if not isinstance(dims, list) or len(dims) != 3 or any(type(x) not in (float,int) or not math.isfinite(x) or not 0.001 <= x <= 10000 for x in dims):
        raise ValueError("Invalid box size")
    x,y,z = [v/2 for v in dims]
    vertices = [(-x,-y,-z),(x,-y,-z),(x,y,-z),(-x,y,-z),(-x,-y,z),(x,-y,z),(x,y,z),(-x,y,z)]
    quads = [(0,3,2,1),(4,5,6,7),(0,1,5,4),(1,2,6,5),(2,3,7,6),(3,0,4,7)]
    faces = [(a,b,c) for a,b,c,d in quads] + [(a,c,d) for a,b,c,d in quads]
    fmt = job.get("format", "obj")
    if fmt == "obj":
        lines = ["# SnarkCompute box"] + ["v %.9g %.9g %.9g" % v for v in vertices] + ["f %d %d %d" % tuple(i+1 for i in f) for f in faces]
        data = ("\n".join(lines)+"\n").encode()
        mime = "model/obj"
    elif fmt == "stl":
        out = io.BytesIO()
        out.write(b"SnarkCompute box".ljust(80,b"\0"))
        out.write(struct.pack("<I",len(faces)))
        for a,b,c in faces:
            p,q,r = vertices[a],vertices[b],vertices[c]
            u = [q[i]-p[i] for i in range(3)]
            v = [r[i]-p[i] for i in range(3)]
            n = (u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0])
            norm = math.sqrt(sum(i*i for i in n))
            out.write(struct.pack("<12fH",*(tuple(i/norm for i in n)+p+q+r),0))
        data = out.getvalue()
        mime = "model/stl"
    else:
        raise ValueError("Unsupported mesh format")
    return data, mime, {"vertices":8,"triangles":12}

def run(job):
    if not isinstance(job,dict) or job.get("op") not in OPERATIONS:
        raise ValueError("Unsupported operation")
    allowed = {"image_convert":{"op","data","format"}, "image_resize":{"op","data","format","width","height"}, "mesh_box":{"op","size","format"}}
    if set(job) - allowed[job["op"]]:
        raise ValueError("Unexpected fields")
    t = time.monotonic()
    data,mime,meta = mesh_box(job) if job["op"]=="mesh_box" else image_operation(job)
    if len(data)>MAX_BYTES:
        raise ValueError("Output size limit")
    return {"ok":True,"op":job["op"],"mime":mime,"data":base64.b64encode(data).decode(),"sha256":hashlib.sha256(data).hexdigest(),"seconds":round(time.monotonic()-t,6),"metadata":meta}

class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(10)
    def reply(self,status,data):
        raw=json.dumps(data,separators=(",",":")).encode()
        self.send_response(status)
        self.send_header("Content-Type","application/json")
        self.send_header("Content-Length",str(len(raw)))
        self.send_header("Cache-Control","no-store")
        self.end_headers()
        self.wfile.write(raw)
    def do_GET(self):
        self.reply(200,{"service":"snarkcompute","version":3,"ok":True,"operations":OPERATIONS,"execution_enabled":bool(os.environ.get("SNARKCOMPUTE_JOB_KEY"))})
    def do_POST(self):
        if not urlsplit(self.path).path.rstrip("/").endswith("/jobs"):
            self.reply(404,{"ok":False,"error":"not_found"})
            return
        key=os.environ.get("SNARKCOMPUTE_JOB_KEY","")
        supplied=self.headers.get("X-SnarkCompute-Key","")
        if not key or not hmac.compare_digest(key.encode(),supplied.encode()):
            self.reply(403,{"ok":False,"error":"forbidden"})
            return
        try:
            if self.headers.get("Transfer-Encoding"):
                raise ValueError("Transfer-Encoding unsupported")
            length=int(self.headers.get("Content-Length","-1"))
            if not 0 < length <= MAX_BYTES*4//3+4096:
                raise ValueError("Request size limit")
            if self.headers.get_content_type()!="application/json":
                raise ValueError("JSON required")
            body=self.rfile.read(length)
            if len(body)!=length:
                raise ValueError("Incomplete body")
            self.reply(200,run(json.loads(body)))
        except (ValueError,TypeError,OSError,Image.DecompressionBombError,OverflowError):
            self.reply(400,{"ok":False,"error":"invalid_job"})
    def log_message(self,*args):
        pass

if __name__=="__main__":
    HTTPServer(("0.0.0.0",7860),Handler).serve_forever()
