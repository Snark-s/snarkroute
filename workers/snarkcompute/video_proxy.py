"""Portable fixed FFmpeg recipe for short editing/review proxies.
Only self-contained MP4 input, video only, no external references, URLs or arbitrary options.
"""
import json
import math
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

LIMIT = 8 * 1024 * 1024
PROFILES = {"preview_360": (640, 360), "preview_720": (1280, 720)}
MAX_DURATION = 20
MAX_PIXELS = 3840 * 2160
MAX_FPS = 60

def tools():
    return shutil.which("ffmpeg"), shutil.which("ffprobe")

def available():
    return all(tools())

def env():
    # Only OS runtime variables needed by the executable, no API credentials.
    return {k:v for k,v in os.environ.items() if k.upper() in {"PATH","SYSTEMROOT","WINDIR","TEMP","TMP","LANG","LC_ALL"}}

def call(args, deadline, **kwargs):
    remaining=deadline-time.monotonic()
    if remaining<=0:
        raise ValueError("Video recipe timeout")
    try:
        return subprocess.run(args, env=env(), timeout=remaining, check=True,
                              stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **kwargs)
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError):
        raise ValueError("Video recipe failed or timed out")

def probe(path, ffprobe, deadline):
    # Force MOV/MP4 demuxer. No playlist formats, no remote protocols, no data references.
    p=call([ffprobe,"-v","error","-max_alloc","134217728","-protocol_whitelist","file",
            "-f","mov","-enable_drefs","0","-use_absolute_path","0",
            "-select_streams","v:0","-show_entries","stream=codec_name,width,height,avg_frame_rate,duration:format=duration",
            "-of","json",str(path)],deadline,stdout=subprocess.PIPE)
    if len(p.stdout)>65536:
        raise ValueError("Probe output limit")
    j=json.loads(p.stdout)
    stream=j.get("streams",[])
    if len(stream)!=1:
        raise ValueError("Expected one video stream")
    s=stream[0]
    w,h=s["width"],s["height"]
    duration=float(s.get("duration") or j["format"]["duration"])
    a,b=map(int,s["avg_frame_rate"].split("/"))
    fps=a/b if b else 0
    if not (type(w) is int and type(h) is int and 1<=w<=4096 and 1<=h<=4096 and w*h<=MAX_PIXELS
            and math.isfinite(duration) and 0<duration<=MAX_DURATION and 0<fps<=MAX_FPS):
        raise ValueError("Unsupported dimensions, duration or fps")
    return {"width":w,"height":h,"duration":duration,"fps":fps,"codec":s["codec_name"]}

def video_proxy_file(source,target,profile):
    if not 12<=source.stat().st_size<=64*1024*1024 or profile not in PROFILES:
        raise ValueError("Invalid video file")
    with source.open("rb") as f:
        if f.read(12)[4:8]!=b"ftyp": raise ValueError("Not MP4")
    ffmpeg,ffprobe=tools()
    if not ffmpeg or not ffprobe: raise ValueError("Video recipe unavailable")
    deadline=time.monotonic()+25
    info=probe(source,ffprobe,deadline)
    # Constant output resolution preserves the whole frame and pads rather than stretches.
    w,h=PROFILES[profile]
    vf=f"scale={w}:{h}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24"
    call([ffmpeg,"-nostdin","-hide_banner","-loglevel","error","-max_alloc","134217728",
          "-protocol_whitelist","file","-f","mov","-enable_drefs","0","-use_absolute_path","0",
          "-threads","2","-i",str(source),"-map","0:v:0","-an","-sn","-dn",
          "-map_metadata","-1","-map_chapters","-1","-filter_threads","2","-vf",vf,
          "-t",str(MAX_DURATION),"-frames:v",str(MAX_DURATION*24),
          "-c:v","libx264","-threads","2","-preset","veryfast","-crf","25",
          "-maxrate","2000k","-bufsize","4000k","-pix_fmt","yuv420p","-movflags","+faststart",
          "-fs",str(LIMIT),"-f","mp4","-n",str(target)],deadline,stdout=subprocess.DEVNULL)
    if target.stat().st_size>LIMIT:
        raise ValueError("Proxy exceeds output limit")
    out=probe(target,ffprobe,deadline)
    if out["width"]!=w or out["height"]!=h or out["codec"]!="h264" or abs(out["fps"]-24)>0.01 or abs(out["duration"]-info["duration"])>0.15:
        raise ValueError("Proxy verification failed")
    return {"recipe":"video-proxy/v1","profile":profile,**out,"sourceDuration":info["duration"],"audio":False}

def video_proxy(data,profile):
    if type(data) is not bytes or not 12<=len(data)<=LIMIT:
        raise ValueError("Inline input limit")
    with tempfile.TemporaryDirectory(prefix="snarkcompute-video-") as d:
        source=Path(d)/"source.mp4"
        target=Path(d)/"proxy.mp4"
        source.write_bytes(data)
        meta=video_proxy_file(source,target,profile)
        return target.read_bytes(),"video/mp4",meta


if __name__ == "__main__":
    import sys, base64, hashlib
    if sys.argv[1:] == ["--probe"]:
        print(json.dumps({"available":available()}))
    elif len(sys.argv)==2 and sys.argv[1] in PROFILES:
        started=time.monotonic()
        try:
            with tempfile.TemporaryDirectory(prefix="snarkcompute-local-video-") as d:
                source=Path(d)/"source.mp4"; target=Path(d)/"proxy.mp4"
                size=0
                with source.open("wb") as f:
                    while True:
                        chunk=sys.stdin.buffer.read(1024*1024)
                        if not chunk: break
                        size+=len(chunk)
                        if size>64*1024*1024: raise ValueError("Input size limit")
                        f.write(chunk)
                meta=video_proxy_file(source,target,sys.argv[1])
                data=target.read_bytes(); mime="video/mp4"
            print(json.dumps({"ok":True,"op":"video_proxy","data":base64.b64encode(data).decode(),"mime":mime,"metadata":meta,"sha256":hashlib.sha256(data).hexdigest(),"seconds":round(time.monotonic()-started,6)}))
        except (ValueError,TypeError,KeyError,OSError,OverflowError):
            print("Video recipe rejected",file=sys.stderr)
            sys.exit(1)
    else:
        sys.exit(2)

