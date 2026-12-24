# Depth worker (Image Lab, «Карта глубины»)

One process per request: `depth_worker.py --encoder vitb|vitl --weights <file> --size 518`.

- Model code `depth_anything_v2/` is Depth Anything V2 / DINOv2 (Apache-2.0 upstream), copied from
  the local Wan preprocessing package; `dpt.py` is trimmed to the network (no OpenCV).
- Weights are NOT in the repository. Base and Large weights are **CC-BY-NC-4.0** (non-commercial).
  Only Small (vits) is Apache-2.0, and it is not installed on this machine.
- Python: `workers/local-upscale/.venv` (torch, numpy, Pillow, safetensors).
- Overrides: `SNARKROUTE_DEPTH_PYTHON`, `SNARKROUTE_DEPTH_VITB`, `SNARKROUTE_DEPTH_VITL`.
