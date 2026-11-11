import type { FastifyInstance } from "fastify";
import { fetchWithTimeout } from "../services/http";
import { normalizeComfyUiModels, normalizeStableDiffusionModels, trimTrailingSlash } from "../services/local-stable-diffusion";
import { listStableDiffusionScripts, readStableDiffusionStatus, stableDiffusionConfig } from "../services/stable-diffusion-local";

export async function registerLocalStableDiffusionRoutes(app: FastifyInstance) {
app.get<{ Querystring: { endpoint?: string; providerType?: string } }>("/api/local-stable-diffusion/models", async (request, reply) => {
  const endpoint = trimTrailingSlash(request.query.endpoint?.trim() || stableDiffusionConfig().baseUrl);
  const comfyUi = /comfy/i.test(request.query.providerType ?? "");
  try {
    const response = await fetchWithTimeout(comfyUi ? `${endpoint}/object_info/CheckpointLoaderSimple` : `${endpoint}/sdapi/v1/sd-models`, 5000);
    if (response.status === 404) return reply.code(404).send({ error: `${comfyUi ? "ComfyUI checkpoint" : "Stable Diffusion WebUI API"} endpoint is not available.` });
    const text = await response.text();
    if (!response.ok) return reply.code(response.status).send({ error: `Local model list failed (${response.status}).` });
    const models = JSON.parse(text) as unknown;
    return { endpoint, models: comfyUi ? normalizeComfyUiModels(models) : normalizeStableDiffusionModels(models) };
  } catch (error) {
    return reply.code(400).send({ error: `Local model server is not reachable at ${endpoint}` });
  }
});

app.get("/api/local-stable-diffusion/capabilities", async (_request, reply) => {
  const config = stableDiffusionConfig();
  if (!config.enabled) return reply.code(503).send({ ok: false, error: "Stable Diffusion is disabled." });
  const status = await readStableDiffusionStatus();
  if (!status.online) return reply.code(503).send({ ok: false, state: status.state, error: status.error || "Stable Diffusion is not ready." });
  try { return reply.send({ ok: true, provider: "stable_diffusion", endpoint: config.baseUrl, scripts: await listStableDiffusionScripts() }); }
  catch { return reply.code(503).send({ ok: false, error: "Stable Diffusion became unavailable." }); }
});

}
