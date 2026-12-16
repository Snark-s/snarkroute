"""Private, bounded resumable transport. No caller paths or arbitrary execution.
One process-local staging slot, expiring after idle timeout; not permanent storage.
"""
import hashlib
import re
import tempfile
import time
from pathlib import Path
from video_proxy import video_proxy_file, PROFILES

CHUNK=1024*1024
LIMIT=64*CHUNK
TTL=600

def digest(data):
    return hashlib.sha256(data).hexdigest()

def hash_file(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f,"sha256").hexdigest()

class Transfer:
    def __init__(self):
        self.slot=None
    def expire(self):
        if self.slot and time.monotonic()-self.slot["touched"]>TTL:
            self.clear()
    def clear(self):
        if self.slot:
            self.slot["temp"].cleanup()
            self.slot=None
    def get(self, ident):
        self.expire()
        if not self.slot or self.slot["id"]!=ident:
            raise ValueError("Unknown transfer")
        self.slot["touched"]=time.monotonic()
        return self.slot
    def status(self,s):
        return {k:s[k] for k in ("id","size","sha256","offset","state")} | ({"result":s["result"]} if s["state"]=="done" else {})
    def begin(self, body):
        self.expire()
        if set(body)!={"id","size","sha256","profile"} or not isinstance(body["id"],str) or not re.fullmatch(r"[a-f0-9]{32}",body["id"]) or type(body["size"]) is not int or not 12<=body["size"]<=LIMIT or not isinstance(body["sha256"],str) or not re.fullmatch(r"[a-f0-9]{64}",body["sha256"]) or body["profile"] not in PROFILES:
            raise ValueError("Invalid transfer")
        if self.slot:
            s=self.get(body["id"])
            if any(s[k]!=body[k] for k in body):
                raise ValueError("Transfer mismatch")
            return self.status(s)
        temp=tempfile.TemporaryDirectory(prefix="snarkcompute-transfer-")
        source=Path(temp.name)/"source.mp4"
        source.touch()
        self.slot={**body,"temp":temp,"source":source,"target":Path(temp.name)/"result.mp4","offset":0,"state":"uploading","touched":time.monotonic()}
        return self.status(self.slot)
    def put(self,ident,offset,data,sha):
        s=self.get(ident)
        if s["state"]!="uploading" or type(offset) is not int or offset<0 or offset%CHUNK or offset>=s["size"] or len(data)!=min(CHUNK,s["size"]-offset) or digest(data)!=sha:
            raise ValueError("Invalid chunk")
        if offset<s["offset"]:
            with s["source"].open("rb") as f:
                f.seek(offset)
                if f.read(len(data))!=data: raise ValueError("Chunk mismatch")
        elif offset==s["offset"]:
            with s["source"].open("r+b") as f:
                f.seek(offset);f.write(data);f.flush()
            s["offset"]+=len(data)
        else:
            raise ValueError("Unexpected offset")
        return self.status(s)
    def execute(self,ident):
        s=self.get(ident)
        if s["state"]=="done": return self.status(s)
        if s["state"]!="uploading" or s["offset"]!=s["size"] or hash_file(s["source"])!=s["sha256"]:
            raise ValueError("Incomplete or corrupt input")
        s["state"]="running"
        start=time.monotonic()
        try:
            meta=video_proxy_file(s["source"],s["target"],s["profile"])
            s["result"]={"ok":True,"op":"video_proxy","mime":"video/mp4","sha256":hash_file(s["target"]),"size":s["target"].stat().st_size,"seconds":round(time.monotonic()-start,6),"metadata":meta}
            s["state"]="done"
            s["source"].unlink()
        except Exception:
            s["state"]="failed"
            raise
        finally:
            s["touched"]=time.monotonic()
        return self.status(s)
    def download(self,ident,offset):
        s=self.get(ident)
        if s["state"]!="done" or type(offset) is not int or offset<0 or offset%CHUNK or offset>=s["result"]["size"]:
            raise ValueError("Invalid result offset")
        with s["target"].open("rb") as f:
            f.seek(offset)
            return f.read(CHUNK)
    def remove(self,ident):
        self.get(ident)
        self.clear()
        return {"deleted":True}
