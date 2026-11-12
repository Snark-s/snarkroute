# Segmind provider for SnarkRoute (2026-11-12)

Segmind is a paid external AI Gateway for images, video, audio and language models.

- Public catalog: GET https://api.segmind.com/models?limit=100&offset=0, no secret.
- Key: Settings / Segmind; server environment SEGMIND_API_KEY. Never save it in route files, chat or logs.
- Free key test: GET https://api.segmind.com/v1/get-user-credits with x-api-key.
- Async inference: one POST /v2/<model-slug>, then GET /v2/requests/<request_id>/status and GET /v2/requests/<request_id>. Never retry a POST whose outcome is unknown.
- Supported output download host: images.segmind.com. Results become standard assets inside the route output directory.
- Provider endpoints: GET /api/providers/segmind/status and /api/providers/segmind/models, main catalog GET /api/models/v1?provider=segmind.
- Provider-neutral routes: ai.text, ai.image.generate and ai.video.generate. The normal routing policy and the paid-call guard still apply.
- average_cost in model metadata is observed Segmind credits, NOT a guaranteed price and NOT USD. Unknown cost remains unknown; permission to spend is required by the shared routing/agent policy (D-17 and provider weekly limits).
- Merely storing a key does not spend credits. No paid inference is part of automated tests.
- Model-specific parameters vary: inspect GET /model/<slug> on the public API to learn their schema.

Official references:
https://docs.segmind.com/docs/serverless-api
https://docs.segmind.com/docs/serverless-api/model-catalog
https://docs.segmind.com/docs/get-started/authentication

Verification: corepack pnpm --filter @snarkroute/segmind build; corepack pnpm --filter @snarkroute/segmind test; focused server TypeScript check.

MVP boundaries: Generic input mapping is not a substitute for model-specific parameter contracts, especially multi-image/video references. There is no reliable per-run fixed price from the public catalog; billable end-to-end testing requires the account key and an explicit spending allowance.
