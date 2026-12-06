# H3 native refinement prototype (2026-12-06)

Status: isolated development branch, CPU tensor tests; not deployed, not a verified model generation capability.

No ComfyUI, node runtime, or workflow server is used by these new modules. They are experimental independent implementations of algorithmic ideas described by https://github.com/yichengup/ComfyUI-YCNodes-MiniMax-H3 (MIT). No WanGP code or dependencies copied. Existing MATLOW backend remains unchanged and currently imports ComfyUI core; the production replacement must use a genuinely independent engine.

## Modules
- workers/minimax-h3/app/backends/h3_native_primitives.py: prompt segments, true-frame overlap weights, CFG interpolation, low-noise knots, tile layout and normalized blending.
- h3_native_refinement.py: reference tensor-level second pass, frame-preserving spatial resize, global seeded noise, per-step tile blending, fixed audio conditioning, cancellation, optional reanchor callback, explicit CFG and video-to-text / video-to-video attention biases. Predictor callback must supply native clean-latent predictions, exact positions and resolved keyframe conditioning.
- h3_native_sglang.py: explicit adapter to the installed SGLang 0.5.19 timestep-stage ABI. Preserves original video/audio sigma knots, inserts synchronized low-noise knots in shared base-time coordinates, uses the native publish method. Never installs a monkeypatch or enables a feature by itself. The installed SGLang version counts original sigma points, not denoise updates; derive count from the actual grid.

## Remaining integration
1. Native SGLang stage lifecycle: opt-in request contract, validate base H3 only, include refinement options in the dedup fingerprint, exclude fixed distilled heads/compiled schedule caches, publish the real step count. GPU smoke through the existing resource dispatcher.
2. Bind native packed token positions and conditional embeddings to relay/distance masks. H3 uses packed self-attention, not ordinary cross-attention. Avoid materializing a full attention matrix; use bounded blocks.
3. Native SGLang 0.5.19 has a single positive denoise branch (CFG 1). Do not claim dynamic CFG without a supported unconditional branch and a quality test.
4. Bind native video/audio archive and keyframes to the second-pass predictor. The reference core preserves audio and frame count but must be checked against real model layouts and conditioning; bilinear latent resize is experimental, not a learned 2K upscaler. Explicitly validate latent compatibility between backends and target resolution.
5. Only after GPU tests and visual A/B comparisons expose switches in existing H3 Studio, API and MCP, then update workshop passport/capability catalog and deploy under normal acceptance. Never stop or replace an active worker without verifying its queue and resource admission.

Tests: run the focused native test modules in the existing H3 WSL Python environment. Tests use synthetic tensors, do not load weights or reserve GPU, and are not evidence of actual H3 inference.


## Opt-in native Sigma Refiner profile

The extension in `app/backends/h3_native_sigma_extension.py` uses SGLang's own out-of-tree package registry. It substitutes only the native timestep stage; the native MiniMax H3 DiT, VAE, encoders and denoising loop remain in use. It does not modify installed SGLang files, start ComfyUI, or advertise a GPU-verified feature. The original process and the default launcher are unchanged.

For an isolated SGLang H3 experiment, set `H3_NATIVE_SIGMA_EXTRA_STEPS=3` before running the existing `scripts/sglang_entrypoint.py` in the H3 WSL environment. Optional `H3_NATIVE_SIGMA_VIDEO_CUTOFF=0.7` specifies the video sigma cutoff. The entrypoint enables the extension with `SGLANG_EXTERNAL_MODEL_PACKAGE`, appends the worker root to the Python module search path, and selects the native SGLang backend. Supported step additions are 1–8. This is a worker-wide opt-in profile, not a per-request UI option. Requests using quality=high are rejected; use lossless. The experimental profile preserves original schedule knots and inserts AV-synchronized knots, with a separate dedup fingerprint. No ordinary runtime is silently switched.

Do not start the experiment while the existing H3 or another GPU task owns the GPU lease. Compare identical seed and target with the normal native backend and record actual DiT evaluations, peak VRAM/RAM, video/audio streams, visual quality and elapsed time before deployment. Remaining items in the earlier section are not complete.


## Native same-canvas Tail experiment (2026-12-07)

The SGLang-native extension now optionally replaces its denoising stage with a subclass that invokes the original full DiT loop twice. No second independent model provider. Set H3_NATIVE_SIGMA_EXTRA_STEPS=3, H3_NATIVE_TAIL_STEPS=4 and optionally H3_NATIVE_TAIL_STRENGTH=0.15 (base-flow strength, (0,0.5]; 1..12 tail updates). Worker-wide opt-in, not a new public API. Explicit sigma profile is currently required. Compilation, breakable CUDA graph and Cache-DiT are disabled/rejected for tail. Normal worker remains unchanged.

Pass one runs the native model normally. Pass two uses its actual 24-channel BCHTW video and 2x32xT audio tensors: independent deterministic CPU noise, native 1x2x2 video packing into 96-wide rows, audio packing into 32-wide rows, separate shifted sigma schedules on one base-flow grid, and the original native conditioning/position plan. Native loop recomputes conditioning on the SAME canvas. First-pass audio latent is restored bit-for-bit for output; it is NOT frozen during pass two, so video/audio alignment still needs a real A/B check. Failure propagates (no silent first-pass success) and restores previous state. Neither high-resolution reanchoring nor tiled DiT execution is implemented by this stage.

The earlier reference tensor-level tiled sampler remains a prototype, not wired into this native denoiser. The next integration must rebuild native canvas and packed position/keyframe rows for higher resolution, and preserve global spatial coordinates through tiles. Do not pretend a same-canvas pass is 2K or that these CPU tests prove a real GPU generation.

Run the focused tests in the existing WSL H3 environment. No GPU or weight loading is required for these tests; the subclass routing test mocks the actual DiT loop. The prior 20-test suite passed including real SGLang timestep-stage execution.
