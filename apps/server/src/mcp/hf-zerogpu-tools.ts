import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { modelGatewayJobService } from "../model-gateway-jobs/service";
import { HF_ZERO_GPU_SPACES, HF_ZEROGPU_PROVIDER, hfZeroGpuStatus, probeHfZeroGpuSpaces } from "../providers/hf-zerogpu";

export const HF_ZEROGPU_INSTRUCTIONS = " Hugging Face ZeroGPU: use hf_zerogpu_status to inspect shared anonymous quota cooldown and exact approved models; hf_zerogpu_generate dispatches free pi-H3 video or FLUX.2 image through the existing Model Gateway, hf_zerogpu_job reads the job status. No paid HF credentials are used. Guest quota is shared across all Spaces and is NOT guaranteed. Never retry quota exhaustion or substitute another Space to evade limits. Model output may be temporary; completed media is downloaded to local SnarkRoute assets.";

export function registerHfZeroGpuTools(server: McpServer, jobs = modelGatewayJobService) {
  server.registerTool("hf_zerogpu_status", {
    description: "Read approved Hugging Face ZeroGPU Spaces and the shared anonymous quota cooldown. This does not consume GPU time.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async () => ({ content: [{ type: "text", text: JSON.stringify({ ...hfZeroGpuStatus(), liveProbes: await probeHfZeroGpuSpaces() }) }] }));

  server.registerTool("hf_zerogpu_generate", {
    description: "Submit a free anonymous ZeroGPU generation through the SnarkRoute Model Gateway. Supported: pi-h3 (video), flow-dppo-flux2 (image). The shared daily guest quota is limited. Returns a persistent job id; poll hf_zerogpu_job. Does not use tokens or payment.",
    inputSchema: {
      model: z.enum(["pi-h3", "flow-dppo-flux2"]),
      prompt: z.string().min(1).max(20000),
      seed: z.number().int().min(0).max(2147483647).optional(),
      steps: z.number().int().min(1).max(16).optional(),
      duration: z.number().min(5).max(15).optional(),
      megapixels: z.number().min(0.25).max(1.5).optional(),
      aspectRatio: z.enum(["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]).optional(),
      width: z.number().int().min(256).max(1536).optional(),
      height: z.number().int().min(256).max(1536).optional(),
      idempotencyKey: z.string().min(1).max(128).optional()
    }
  }, async input => {
    try {
      const media = HF_ZERO_GPU_SPACES[input.model].media;
      const params = {
        ...(input.seed === undefined ? {} : { seed: input.seed }),
        ...(input.steps === undefined ? {} : { steps: input.steps }),
        ...(input.duration === undefined ? {} : { duration: input.duration }),
        ...(input.megapixels === undefined ? {} : { megapixels: input.megapixels }),
        ...(input.aspectRatio === undefined ? {} : { aspectRatio: input.aspectRatio }),
        ...(input.width === undefined ? {} : { width: input.width }),
        ...(input.height === undefined ? {} : { height: input.height })
      };
      const job = await jobs.create({
        capability: media === "video" ? "video.generate" : "image.generate",
        nodeType: media === "video" ? "ai.video.generate" : "ai.image.generate",
        outputMediaType: media,
        modelId: HF_ZEROGPU_PROVIDER + ":" + input.model,
        providerModelId: input.model,
        provider: HF_ZEROGPU_PROVIDER,
        prompt: input.prompt,
        parameters: params,
        hostType: "api",
        sourceContext: { client: "mcp", tool: "hf_zerogpu_generate", anonymous: true },
        idempotencyKey: input.idempotencyKey
      });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, jobId: job.id, status: job.status, provider: HF_ZEROGPU_PROVIDER, model: input.model, apiCost: 0 }) }] };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "Unknown error" }) }] };
    }
  });
  server.registerTool("hf_zerogpu_job", {
    description: "Read a ZeroGPU media job saved in the shared SnarkRoute Model Gateway; read-only and does not consume GPU quota.",
    inputSchema: { jobId: z.string().regex(/^gen_[a-f0-9-]+$/i) },
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async input => {
    const job = await jobs.get(input.jobId);
    if (!job || job.request.provider !== HF_ZEROGPU_PROVIDER) {
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, error: "Unknown ZeroGPU job" }) }] };
    }
    return { content: [{ type: "text", text: JSON.stringify({
      ok: true, jobId: job.id, status: job.status, progress: job.progress,
      resultPath: job.status === "completed" ? job.result?.path : undefined,
      mimeType: job.result?.mimeType, error: job.error,
      cost: job.costs?.providerCost ?? 0, completedAt: job.completedAt
    }) }] };
  });
}
