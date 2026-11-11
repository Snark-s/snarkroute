# Stable Diffusion AUTOMATIC1111

SnarkRoute manages the owner's loopback-only AUTOMATIC1111 WebUI as runtime and provider
`stable_diffusion`. The expected installation is `I:\AI\stable-diffusion`; set
`STABLE_DIFFUSION_ENABLED=1` to enable it and optionally override the root with
`STABLE_DIFFUSION_ROOT`. SnarkRoute does not install or download weights.

## Runtime

The runtime uses port 7860 from `service-endpoints.json` and starts:

```text
venv\Scripts\python.exe launch.py --skip-prepare-environment --api --port 7860
  --no-download-sd-model --opt-sdp-attention --no-half-vae
  --data-dir I:\AI\stable-diffusion --models-dir I:\AI\models
```

It deliberately does not pass `--listen`. Readiness requires valid responses from both
`/sdapi/v1/options` and `/sdapi/v1/sd-models`. Managed launches also wait for the latest
`Startup time:` marker: WebUI exposes its APIs before initializing extension arguments.
An occupied port is not success. Output is
captured in `apps/server/data/stable-diffusion-runtime.log`, exposed by the Workshop terminal.
The generic runtime deck supplies launch, stop, open, and terminal actions. The Workshop's
«Инструменты» tab also has a Stable Diffusion launch tile with the owner's supplied icon.
Its «Терминал» button opens the existing Stable Diffusion WebUI tab in the common terminal
panel, including when SD is stopped. The launch tile reserves resources through the dispatcher
and waits for full WebUI readiness before opening it; failures also open its terminal.

The migrated configuration uses `sd_checkpoint_cache=0` and `sd_checkpoints_limit=1`.
The old value of three cached checkpoints exhausted host RAM and the dispatcher refused
generation. All checkpoints remain on disk and can still be selected. The daemon uses
`HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1`; new weights require explicit maintenance.

The installation is v1.10.1 plus the maintainer's middleware startup fix
[`e936dbb4`](https://github.com/AUTOMATIC1111/stable-diffusion-webui/commit/e936dbb43b8e0f2bbd443e6188f88f0f3fd3b731)
(local cherry-pick `d24909f9`). It fixes the FastAPI late-middleware race during API startup.

## Models and execution

The Model Catalog reads live `/sdapi/v1/sd-models` entries. Their real `title` is the
`providerModelId`; no checkpoint is invented. A stopped or unverified WebUI contributes no
available model. The older `/api/local-stable-diffusion/models` discovery route remains for
manual connections. `/api/local-stable-diffusion/capabilities` also returns the live WebUI
script list without hardcoding extensions.

`ai.image.generate` routes provider `stable_diffusion` through
`withLocalRuntimeLease("stable_diffusion", checkpoint, ...)`, starts the managed runtime on
demand, and calls `/sdapi/v1/txt2img`. The selected checkpoint is sent as a temporary
`override_settings.sd_model_checkpoint`. Generated PNGs become normal route assets. Cost is
recorded as exactly zero local API cost, with provider/model provenance retained.

MCP: `image_generate(provider="stable_diffusion", model="<providerModelId from models_list>")`.
Optional `negativePrompt`, `samplerName`, `cfg`, and `alwaysonScripts` reach the installed
WebUI scripts (including ControlNet and ADetailer) through the same resource lease.

WebUI configuration, extensions and generated data stay under the I: installation. Override
the shared weights with `STABLE_DIFFUSION_MODELS_DIR`; `STABLE_DIFFUSION_CACHE_DIR` defaults
to `I:\AI\cache`. Normal starts skip all package installers and weight downloads. Explicit
maintenance: `scripts/sd-migrate-install.py`; the original installation is retained for rollback.
