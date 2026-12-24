# Vision worker (Image Lab)

One process per request: `vision_worker.py --op depth|normals|segmentation|stereo|relight|psd`.

- `depth_anything_v2/` is Depth Anything V2 / DINOv2 code (Apache-2.0 upstream), copied from the local
  Wan preprocessing package; `dpt.py` is trimmed to the network (no OpenCV).
- Weights are NOT in the repository. Depth **Small** (vits) is Apache-2.0; **Base and Large are
  CC-BY-NC-4.0** (non-commercial). Normals, stereo, relight and PSD use Small.
- Segmentation and PSD masks: `~/.u2net/u2net.onnx` (U2-Net, Apache-2.0), CPU.
- Python: `workers/local-upscale/.venv` (torch, numpy, Pillow, safetensors, onnxruntime).
- Overrides: `SNARKROUTE_DEPTH_PYTHON`, `SNARKROUTE_DEPTH_ROOT`, `SNARKROUTE_U2NET`.
