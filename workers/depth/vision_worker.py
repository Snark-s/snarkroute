"""Image Lab vision ops: PNG on stdin -> PNG (or PSD for --op psd) on stdout."""

import argparse
import io
import json
import struct
import sys

import numpy as np
from PIL import Image

CONFIGS = {
    "vits": {"features": 64, "out_channels": [48, 96, 192, 384]},
    "vitb": {"features": 128, "out_channels": [96, 192, 384, 768]},
    "vitl": {"features": 256, "out_channels": [256, 512, 1024, 1024]},
}
MIN_FREE_VRAM = {"vits": 2 * 1024**3, "vitb": 3 * 1024**3, "vitl": 5 * 1024**3}
PSD_MAX_PIXELS = 6_000_000


def depth_map(image, args):
    """Depth in 0..1, 1 = near."""
    import torch
    import torch.nn.functional as F

    from depth_anything_v2.dpt import DepthAnythingV2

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

    w, h = image.size
    scale = min(args.size / min(w, h), 2520 / max(w, h))
    tw, th = (max(14, round(v * scale / 14) * 14) for v in (w, h))
    x = np.asarray(image.convert("RGB").resize((tw, th), Image.BICUBIC), dtype=np.float32) / 255.0
    x = (x - np.float32([0.485, 0.456, 0.406])) / np.float32([0.229, 0.224, 0.225])
    x = torch.from_numpy(x).permute(2, 0, 1)[None].to(device)
    with torch.inference_mode():
        d = F.interpolate(model(x)[:, None], (h, w), mode="bilinear", align_corners=True)[0, 0]
    d = d.float().cpu().numpy()
    sys.stderr.write(json.dumps({"device": device}))
    return (d - d.min()) / max(float(d.max() - d.min()), 1e-6)


def normals(d, strength):
    """Unit normals from depth: x right, y up, z to the viewer."""
    h, w = d.shape
    gy, gx = np.gradient(d * (strength * min(h, w) * 0.25))
    n = np.dstack([-gx, gy, np.ones_like(d)])
    return n / np.linalg.norm(n, axis=2, keepdims=True)


def normal_image(n, directx):
    n = n.copy()
    if directx:
        n[..., 1] *= -1
    return Image.fromarray(((n * 0.5 + 0.5) * 255 + 0.5).astype(np.uint8), "RGB")


def shift_view(rgb, d, shift):
    """Forward warp of one eye; near pixels win, holes take the farther neighbour."""
    h, w = d.shape
    out, depth = np.zeros_like(rgb), np.full((h, w), np.inf, np.float32)
    cols = np.arange(w)
    for y in range(h):
        order = np.argsort(d[y], kind="stable")
        target = np.clip(np.rint(order + shift[y, order]).astype(int), 0, w - 1)
        out[y, target] = rgb[y, order]
        depth[y, target] = d[y, order]
        filled = np.isfinite(depth[y])
        left = np.maximum.accumulate(np.where(filled, cols, 0))
        right = np.minimum.accumulate(np.where(filled, cols, w - 1)[::-1])[::-1]
        pick = np.where(depth[y, left] <= depth[y, right], left, right)
        out[y] = np.where(filled[:, None], out[y], out[y, pick])
    return out


def stereo(image, d, strength, mode):
    rgb = np.asarray(image.convert("RGB"))
    half = (d - 0.5) * (strength / 100.0) * d.shape[1] / 2
    left, right = shift_view(rgb, d, half), shift_view(rgb, d, -half)
    if mode == 1:  # red-cyan anaglyph
        return Image.fromarray(np.dstack([left[..., 0], right[..., 1], right[..., 2]]))
    return Image.fromarray(np.concatenate([left, right], axis=1))


def relight(image, d, azimuth, elevation, intensity, ambient, relief):
    """Azimuth: 0 = from the right, 90 = from the top. A flat surface keeps its brightness."""
    pad = np.pad(d, 1, mode="edge")
    soft = sum(pad[y:y + d.shape[0], x:x + d.shape[1]] for y in range(3) for x in range(3)) / 9
    n = normals(soft, relief)
    a, e = np.radians(azimuth), np.radians(elevation)
    light = np.array([np.cos(a) * np.cos(e), np.sin(a) * np.cos(e), np.sin(e)], np.float32)
    shade = (ambient + intensity * np.clip(n @ light, 0, None)) / (ambient + intensity * light[2])
    rgb = np.asarray(image.convert("RGB"), np.float32) * shade[..., None]
    return Image.fromarray(np.clip(rgb + 0.5, 0, 255).astype(np.uint8))


def foreground_mask(image, weights):
    """U2-Net salient object mask (Apache-2.0), CPU."""
    import onnxruntime as ort

    x = np.asarray(image.convert("RGB").resize((320, 320), Image.LANCZOS), np.float32)
    x /= max(float(x.max()), 1.0)
    x = (x - np.float32([0.485, 0.456, 0.406])) / np.float32([0.229, 0.224, 0.225])
    session = ort.InferenceSession(weights, providers=["CPUExecutionProvider"])
    m = session.run(None, {session.get_inputs()[0].name: x.transpose(2, 0, 1)[None]})[0][0, 0]
    m = (m - m.min()) / max(float(m.max() - m.min()), 1e-6)
    return Image.fromarray((m * 255 + 0.5).astype(np.uint8), "L").resize(image.size, Image.LANCZOS)


def write_psd(size, layers, composite):
    """8-bit RGB PSD with raw RGBA layers, bottom to top: [(name, RGBA image, visible)]."""
    w, h = size
    records, pixels = b"", []
    for name, layer, visible in layers:
        planes = layer.convert("RGBA").split()
        records += struct.pack(">4iH", 0, 0, h, w, 4)
        records += b"".join(struct.pack(">hI", cid, 2 + w * h) for cid in (0, 1, 2, -1))
        ascii_name = name.encode("ascii", "replace")[:255]
        pascal = bytes([len(ascii_name)]) + ascii_name
        pascal += b"\0" * (-len(pascal) % 4)
        uni = struct.pack(">I", len(name)) + name.encode("utf-16-be")
        uni += b"\0" * (-len(uni) % 4)
        extra = struct.pack(">II", 0, 0) + pascal + b"8BIMluni" + struct.pack(">I", len(uni)) + uni
        records += b"8BIMnorm" + struct.pack(">4BI", 255, 0, 0 if visible else 2, 0, len(extra)) + extra
        for plane in planes:
            pixels += [b"\0\0", plane.tobytes()]
    info = struct.pack(">h", len(layers)) + records + b"".join(pixels)
    info += b"\0" * (len(info) % 2)
    section = struct.pack(">I", len(info)) + info + struct.pack(">I", 0)
    head = b"8BPS" + struct.pack(">H6xHIIHH", 1, 3, h, w, 8, 3) + struct.pack(">II", 0, 0)
    merged = b"".join(p.tobytes() for p in composite.convert("RGB").split())
    return head + struct.pack(">I", len(section)) + section + b"\0\0" + merged


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--op", required=True, choices=["depth", "normals", "segmentation", "stereo", "relight", "psd"])
    ap.add_argument("--encoder", choices=CONFIGS, default="vits")
    ap.add_argument("--weights", default="")
    ap.add_argument("--mask-weights", default="")
    ap.add_argument("--params", default="{}")
    args = ap.parse_args()
    p = json.loads(args.params)
    args.size = int(p.get("size", 518))

    image = Image.open(io.BytesIO(sys.stdin.buffer.read()))
    image.load()
    if args.op == "psd" and image.width * image.height > PSD_MAX_PIXELS:
        sys.exit("PSD: maximum 6 megapixels.")
    out = io.BytesIO()

    if args.op == "segmentation":
        mask = foreground_mask(image, args.mask_weights)
        if p.get("cutout", 0) >= 0.5:
            result = image.convert("RGBA")
            result.putalpha(mask)
        else:
            result = mask
        result.save(out, "PNG")
    else:
        d = depth_map(image, args)
        if args.op == "depth":
            if p.get("invert", 0) >= 0.5:
                d = 1 - d
            Image.fromarray((d * 65535 + 0.5).astype(np.uint16)).save(out, "PNG")
        elif args.op == "normals":
            normal_image(normals(d, p.get("strength", 1)), p.get("directx", 0) >= 0.5).save(out, "PNG")
        elif args.op == "stereo":
            stereo(image, d, p.get("strength", 2.5), int(round(p.get("mode", 0)))).save(out, "PNG")
        elif args.op == "relight":
            relight(image, d, p.get("azimuth", 135), p.get("elevation", 40), p.get("intensity", 1),
                    p.get("ambient", 0.45), p.get("relief", 1)).save(out, "PNG")
        else:
            rgba = image.convert("RGBA")
            mask = foreground_mask(image, args.mask_weights)
            front, back = rgba.copy(), rgba.copy()
            front.putalpha(mask)
            back.putalpha(mask.point(lambda v: 255 - v))
            layers = [
                ("Оригинал", rgba, True),
                ("Фон", back, False),
                ("Передний план", front, False),
                ("Глубина", Image.fromarray((d * 255 + 0.5).astype(np.uint8), "L"), False),
                ("Нормали", normal_image(normals(d, 1), False), False),
            ]
            out.write(write_psd(image.size, layers, rgba))
    sys.stdout.buffer.write(out.getvalue())


if __name__ == "__main__":
    main()
