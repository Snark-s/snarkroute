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
import re
import struct
import subprocess
from pathlib import Path
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlsplit
from PIL import Image, ImageOps
from video_proxy import video_proxy, available as video_proxy_available
from artifact_transfer import Transfer, CHUNK, LIMIT as TRANSFER_LIMIT, TTL
TRANSFER=Transfer()

MAX_BYTES = 8 * 1024 * 1024
MAX_PIXELS = 16 * 1024 * 1024
MAX_SIDE = 4096
Image.MAX_IMAGE_PIXELS = MAX_PIXELS
RECIPE = Path("/recipe/snarkcompute-image-lab-runner.mjs")
NODE = Path("/usr/local/bin/node")
OPERATIONS = ("image_convert", "image_resize", "mesh_box")

def available_operations():
    return OPERATIONS + (("image_lab",) if RECIPE.is_file() and NODE.is_file() else ()) + (("video_proxy",) if video_proxy_available() else ())

def image_lab(job):
    if set(job) != {"op", "data", "operations"} or "image_lab" not in available_operations():
        raise ValueError("Recipe unavailable or invalid")
    raw = binary(job["data"])
    with Image.open(io.BytesIO(raw), formats=["PNG", "JPEG", "WEBP"]) as src:
        if src.width * src.height > 16000000 or getattr(src, "n_frames", 1) != 1:
            raise ValueError("Recipe image limit")
        mime = {"PNG":"png", "JPEG":"jpeg", "WEBP":"webp"}[src.format]
        width,height=src.size
    ops = job["operations"]
    if not isinstance(ops, list) or not 1 <= len(ops) <= 8:
        raise ValueError("Invalid recipe stages")
    schema = {"sobel":set(), "canny":{"low","high"}, "threshold":{"threshold"}, "invert":set(), "grayscale":set(), "color":{"brightness","saturation","contrast","hue"}}
    for op in ops:
        if not isinstance(op,dict) or set(op)-{"id","params"} or not isinstance(op.get("id"),str) or op["id"] not in schema:
            raise ValueError("Unsupported recipe stage")
        params=op.get("params",{})
        if not isinstance(params,dict) or set(params)-schema[op["id"]] or any(type(v) not in (int,float) or not math.isfinite(v) for v in params.values()):
            raise ValueError("Invalid stage parameters")
    payload=json.dumps({"dataBase64":"data:image/"+mime+";base64,"+job["data"],"operations":ops}).encode()
    # Only a fixed, reviewed application entrypoint; no credentials or request-controlled command arguments.
    try:
        p=subprocess.run([str(NODE),"--experimental-strip-types","--max-old-space-size=512",str(RECIPE)],
            input=payload,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=25,check=True,
            env={"PATH":"/usr/local/bin:/usr/bin:/bin","LANG":"C.UTF-8","VIPS_CONCURRENCY":"2","NODE_ENV":"production"})
    except (subprocess.TimeoutExpired,subprocess.CalledProcessError):
        raise ValueError("Recipe failed or exceeded runtime budget")
    if len(p.stdout)>MAX_BYTES*4//3+4096:
        raise ValueError("Recipe output limit")
    result=json.loads(p.stdout)
    data=binary(result["data"])
    if hashlib.sha256(data).hexdigest()!=result.get("sha256") or result.get("width")!=width or result.get("height")!=height or result.get("operations")!=[o["id"] for o in ops]:
        raise ValueError("Recipe integrity failure")
    return data,"image/png",{"width":width,"height":height,"recipe":"image-lab/v1","operations":result["operations"]}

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
    if not isinstance(job,dict) or job.get("op") not in available_operations():
        raise ValueError("Unsupported operation")
    allowed = {"image_convert":{"op","data","format"}, "image_resize":{"op","data","format","width","height"}, "mesh_box":{"op","size","format"}, "image_lab":{"op","data","operations"}, "video_proxy":{"op","data","profile"}}
    if set(job) - allowed[job["op"]]:
        raise ValueError("Unexpected fields")
    t = time.monotonic()
    data,mime,meta = video_proxy(binary(job.get("data")),job.get("profile")) if job["op"]=="video_proxy" else image_lab(job) if job["op"]=="image_lab" else mesh_box(job) if job["op"]=="mesh_box" else image_operation(job)
    if len(data)>MAX_BYTES:
        raise ValueError("Output size limit")
    return {"ok":True,"op":job["op"],"mime":mime,"data":base64.b64encode(data).decode(),"sha256":hashlib.sha256(data).hexdigest(),"seconds":round(time.monotonic()-t,6),"metadata":meta}

def job_key():
    key = os.environ.get("SNARKCOMPUTE_JOB_KEY", "")
    return key if re.fullmatch(r"[0-9a-fA-F]{64}", key) else ""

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
        self.reply(200,{"service":"snarkcompute","version":3,"ok":True,"operations":available_operations(),"execution_enabled":bool(job_key()),"artifact_transfer":{"version":1,"max_bytes":TRANSFER_LIMIT,"chunk_bytes":CHUNK,"ttl_seconds":TTL,"recipes":["video_proxy"]} if video_proxy_available() else None})
    def do_POST(self):
        path=urlsplit(self.path).path.rstrip("/")
        transfer= re.search(r"/transfer/(begin|[a-f0-9]{32}/(?:status|chunk|run|download|delete))$",path)
        if not path.endswith("/jobs") and not transfer:
            self.reply(404,{"ok":False,"error":"not_found"})
            return
        key=job_key()
        supplied=self.headers.get("X-SnarkCompute-Key","")
        if not key or not hmac.compare_digest(key.encode(),supplied.encode()):
            self.reply(403,{"ok":False,"error":"forbidden"})
            return
        try:
            if self.headers.get("Transfer-Encoding"):
                raise ValueError("Transfer-Encoding unsupported")
            length=int(self.headers.get("Content-Length","-1"))
            chunk=bool(transfer and path.endswith("/chunk"))
            max_length=CHUNK if chunk else 8192 if transfer else MAX_BYTES*4//3+4096
            if not 0 < length <= max_length:
                raise ValueError("Request size limit")
            if self.headers.get_content_type()!=("application/octet-stream" if chunk else "application/json"):
                raise ValueError("Wrong content type")
            body=self.rfile.read(length)
            if len(body)!=length:
                raise ValueError("Incomplete body")
            if not transfer:
                self.reply(200,run(json.loads(body)))
                return
            action=transfer.group(1)
            if action=="begin":
                self.reply(200,TRANSFER.begin(json.loads(body)))
                return
            ident,verb=action.split("/")
            if verb=="chunk":
                self.reply(200,TRANSFER.put(ident,int(self.headers.get("X-Chunk-Offset","-1")),body,self.headers.get("X-Chunk-Sha256","")))
                return
            args=json.loads(body)
            if verb=="download":
                if set(args)!={"offset"}: raise ValueError("Invalid download request")
                data=TRANSFER.download(ident,args["offset"])
                self.send_response(200)
                self.send_header("Content-Type","application/octet-stream")
                self.send_header("Content-Length",str(len(data)))
                self.send_header("Cache-Control","no-store")
                self.end_headers()
                self.wfile.write(data)
            elif args!={}: raise ValueError("Unexpected fields")
            elif verb=="status": self.reply(200,TRANSFER.status(TRANSFER.get(ident)))
            elif verb=="run": self.reply(200,TRANSFER.execute(ident))
            elif verb=="delete": self.reply(200,TRANSFER.remove(ident))
        except (ValueError,TypeError,KeyError,ZeroDivisionError,OSError,Image.DecompressionBombError,OverflowError,AttributeError):
            self.reply(400,{"ok":False,"error":"invalid_job"})
    def log_message(self,*args):
        pass

class TransferServer(HTTPServer):
    def service_actions(self):
        TRANSFER.expire()

if __name__=="__main__":
    TransferServer(("0.0.0.0",7860),Handler).serve_forever()
