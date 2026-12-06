"""Backend-neutral H3 enhancement primitives; no ComfyUI or GPU dependency.
Experimental independent implementation of algorithms described by YCNodes README.
Not wired into a model sampler; does not advertise generation capabilities.
"""
import math
from dataclasses import dataclass

@dataclass(frozen=True)
class Segment:
    text: str
    start: int
    end: int  # exclusive pixel-frame boundary

def prompt_segments(local_prompts, frames, lengths=None):
    texts = [p.strip() for p in local_prompts.split("|")]
    if not isinstance(frames, int) or frames < len(texts) or any(not t for t in texts):
        raise ValueError("Expected nonempty prompts and at least one frame per segment")
    if lengths is None:
        q, r = divmod(frames, len(texts))
        lengths = [q + (i < r) for i in range(len(texts))]
    if len(lengths) != len(texts) or any(type(n) is not int or n <= 0 for n in lengths) or sum(lengths) != frames:
        raise ValueError("Segment lengths must be positive integers summing to frame count")
    start = 0
    result = []
    for text, n in zip(texts, lengths):
        result.append(Segment(text, start, start + n))
        start += n
    return tuple(result)

def temporal_overlap_weights(segments, frame_spans):
    """Fraction of each latent token's real frame span belonging to each prompt.
    Caller supplies the native VAE temporal mapping, never assumes fixed stride.
    """
    if not frame_spans or any(type(n) is not int or n <= 0 for n in frame_spans):
        raise ValueError("Invalid temporal spans")
    if not segments or sum(frame_spans) != segments[-1].end:
        raise ValueError("Temporal coverage mismatch")
    result, start = [], 0
    for n in frame_spans:
        end = start + n
        result.append(tuple(max(0, min(end, s.end) - max(start, s.start)) / n for s in segments))
        start = end
    return tuple(result)

def cfg_at_sigma(sigma, low=0.9, high=1.1, start=3.0, end=0.0):
    if not all(math.isfinite(x) for x in (sigma,low,high,start,end)) or not (0 <= end < start and 0.5 <= low <= 2 and 0.5 <= high <= 2 and sigma >= 0):
        raise ValueError("Invalid CFG schedule")
    t = min(1., max(0., (start - sigma)/(start-end)))
    return low + (high-low)*t

def refine_sigmas(sigmas, extra_steps=1, start=0.7, end=0., spacing="cosine"):
    """Insert extra samples into existing intervals in low-sigma range.
    All original samples are retained, including exact zero terminal sigma.
    """
    a = tuple(float(s) for s in sigmas)
    if len(a)<2 or any(not math.isfinite(s) or s<0 for s in a) or any(x<=y for x,y in zip(a,a[1:])):
        raise ValueError("Sigmas must strictly descend and be finite/nonnegative")
    if type(extra_steps) is not int or not 0<=extra_steps<=15 or not 0<=end<start or spacing not in ("cosine","linear","exponential"):
        raise ValueError("Invalid refinement parameters")
    intervals = [i for i,(x,y) in enumerate(zip(a,a[1:])) if min(x,start)>max(y,end)]
    if not intervals or not extra_steps:
        return a
    counts = {i:0 for i in intervals}
    for k in range(extra_steps):
        i = max(intervals,key=lambda i:(min(a[i],start)-max(a[i+1],end))/(counts[i]+1))
        counts[i]+=1
    out=[]
    for i,(x,y) in enumerate(zip(a,a[1:])):
        out.append(x)
        n=counts.get(i,0)
        lo,hi=max(y,end),min(x,start)
        for k in range(1,n+1):
            t=k/(n+1)
            if spacing=="cosine": t=math.sin(math.pi*t/2)
            elif spacing=="exponential": t=math.expm1(t)/math.expm1(1)
            out.append(hi-(hi-lo)*t)
    out.append(a[-1])
    if any(x<=y for x,y in zip(out,out[1:])):
        raise ValueError("Schedule precision insufficient for refinement")
    return tuple(out)

def tile_intervals(size, tiles=2, overlap=8, alignment=2):
    """One-axis latent tiles, aligned for native patch size; [start,end)."""
    if any(type(v) is not int for v in (size,tiles,overlap,alignment)) or min(size,tiles,alignment)<=0 or overlap<0 or size%alignment or overlap%alignment or tiles>size//alignment:
        raise ValueError("Invalid tile geometry")
    units=size//alignment
    edges=[(i*units//tiles)*alignment for i in range(tiles+1)]
    return tuple((max(0,a-overlap if i else a), min(size,b+overlap if i+1<tiles else b)) for i,(a,b) in enumerate(zip(edges,edges[1:])))

def tile_weights(size, intervals):
    """Normalized cosine blending weights. No sampler/noise generation here."""
    if size<=0 or not intervals or any(not 0<=a<b<=size for a,b in intervals):
        raise ValueError("Invalid intervals")
    rows=[]
    for i,(a,b) in enumerate(intervals):
        left=max(0,intervals[i-1][1]-a) if i else 0
        right=max(0,b-intervals[i+1][0]) if i+1<len(intervals) else 0
        row=[0.]*size
        for k in range(a,b):
            l=0.5-0.5*math.cos(math.pi*(k-a+0.5)/left) if left and k<a+left else 1.
            r=0.5-0.5*math.cos(math.pi*(b-k-0.5)/right) if right and k>=b-right else 1.
            row[k]=l*r
        rows.append(row)
    sums=[sum(row[k] for row in rows) for k in range(size)]
    if any(s<=0 for s in sums):
        raise ValueError("Tile coverage gap")
    return tuple(tuple(w/s for w,s in zip(row,sums)) for row in rows)
