"""Depth Anything V2: PNG on stdin -> 16-bit grayscale PNG on stdout (white = near)."""

import argparse
import io
import json
import sys

import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image

from depth_anything_v2.dpt import DepthAnythingV2

CONFIGS = {
    "vitb": {"features": 128, "out_channels": [96, 192, 384, 768]},
    "vitl": {"features": 256, "out_channels": [256, 512, 1024, 1024]},
}
MIN_FREE_VRAM = {"vitb": 3 * 1024**3, "vitl": 5 * 1024**3}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--encoder", choices=CONFIGS, required=True)
    ap.add_argument("--weights", required=True)
    ap.add_argument("--size", type=int, default=518)
    args = ap.parse_args()

    if args.weights.endswith(".safetensors"):
        from safetensors.torch import load_file

        state = load_file(args.weights)
    else:
        state = torch.load(args.weights, map_location="cpu", weights_only=True)
    model = DepthAnythingV2(encoder=args.encoder, **CONFIGS[args.encoder])
    model.load_state_dict(state)
    model.eval()

    # Do not push other GPU jobs out of memory: fall back to CPU when VRAM is busy.
    device = "cpu"
    if torch.cuda.is_available() and torch.cuda.mem_get_info()[0] >= MIN_FREE_VRAM[args.encoder]:
        device = "cuda"
    model.to(device)

    image = Image.open(io.BytesIO(sys.stdin.buffer.read())).convert("RGB")
    w, h = image.size
    # Shorter side -> size, both sides multiple of 14; the long side is capped for panoramas.
    scale = min(args.size / min(w, h), 2520 / max(w, h))
    tw, th = (max(14, round(v * scale / 14) * 14) for v in (w, h))
    x = np.asarray(image.resize((tw, th), Image.BICUBIC), dtype=np.float32) / 255.0
    x = (x - np.float32([0.485, 0.456, 0.406])) / np.float32([0.229, 0.224, 0.225])
    x = torch.from_numpy(x).permute(2, 0, 1)[None].to(device)

    with torch.inference_mode():
        d = F.interpolate(model(x)[:, None], (h, w), mode="bilinear", align_corners=True)[0, 0]
    d = d.float().cpu().numpy()
    d = (d - d.min()) / max(float(d.max() - d.min()), 1e-6)
    out = io.BytesIO()
    Image.fromarray((d * 65535 + 0.5).astype(np.uint16)).save(out, "PNG")
    sys.stdout.buffer.write(out.getvalue())
    sys.stderr.write(json.dumps({"device": device}))


if __name__ == "__main__":
    main()
