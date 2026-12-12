# AnyMove completion note — 2026-12-10

Implemented in the existing AnyMove/SnarkRoute path:

- Capture accepts `mp4`, `mov`, `webm`, `avi`, and `mkv` inside the bounded AnyMove root.
- `mocap.detect` is invoked with `ANYMOVE_DEVICE=cpu`; capture metrics validate and record the expected NPZ arrays (`front_uv`, `side_uv`, `front_conf`, `side_conf`).
- On native OpenCV/codec failure, capture creates `workspace/<capture-job>/input-ffmpeg.mp4` with FFmpeg and retries; the source video is never overwritten. `ANYMOVE_FFMPEG_PATH` can pin the approved FFmpeg executable.
- `system.ts` now forwards `captureJob` to solve; MCP and launcher can solve directly from the capture result. Creature/job/path guards remain enforced.
- Existing GLB + `rig.json` import/rig and Model Gateway-only video policy remain in place; no direct fal, ComfyUI, or paid generation was used.

Evidence and checks:

- Verified source input: `Y:/Приложения/AnyMove/workspace/smoke-capture/dragon-mjpeg.avi` — OpenCV opened/first frame true, 124 frames, 24 fps, 1344x768.
- Live status: Python/torch/numpy and trained dragon reader are ready; dragon mesh and reference exist.
- `corepack pnpm --filter @snarkroute/server build` — passed.
- `node scripts/passport-check.mjs` — passed.
- `graphify update .` — completed.
- Vitest was not runnable: esbuild child-process creation returned `spawn UNKNOWN`.
- Full rig → capture → solve → apply smoke was not claimed: the direct compiled-module runner could not resolve the server's extensionless ESM imports, while `tsx` hit the same `spawn UNKNOWN`; SnarkBridge admission/diagnostics also refused because this session has `approval policy is never`. No new animated GLB was therefore asserted.
- `ffmpeg.exe` is not discoverable on the current PATH; the fallback is implemented but its live branch requires an approved executable via PATH or `ANYMOVE_FFMPEG_PATH`.
