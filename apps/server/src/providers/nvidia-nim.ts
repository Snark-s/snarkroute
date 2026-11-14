import type { NodeRunner } from "@snarkroute/executor";

export const NVIDIA_NEMOTRON_MODEL = "nvidia/nemotron-3-ultra-550b-a55b";
export const NVIDIA_NIM_BASE_URL = "https://integrate.api.nvidia.com/v1";

type ClientOptions = { apiKey?: string; fetchImpl?: typeof fetch };

export function nvidiaNimConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.NVIDIA_API_KEY?.trim());
}

export function createNvidiaNemotronTextNodeRunner(options: ClientOptions = {}): NodeRunner {
  return async ({ node, params, inputs, context }) => {
    const key = (options.apiKey ?? process.env.NVIDIA_API_KEY)?.trim();
    if (!key) throw new Error("NVIDIA_API_KEY is not configured.");
    const model = nonempty(params.providerModelId) ?? nonempty(params.model) ?? NVIDIA_NEMOTRON_MODEL;
    if (model !== NVIDIA_NEMOTRON_MODEL) throw new Error("Unrecognized NVIDIA NIM model.");
    const prompt = inputText(inputs.prompt) ?? nonempty(params.prompt);
    const systemPrompt = inputText(inputs.systemPrompt) ?? nonempty(params.systemPrompt);
    const suppliedMessages = Array.isArray(params.messages) ? params.messages : undefined;
    if (!suppliedMessages && !prompt) throw new Error("Nemotron needs a prompt or messages.");
    const messages = suppliedMessages ?? [
      ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
      { role: "user", content: prompt }
    ];
    const body: Record<string, unknown> = {
      model, messages, stream: false,
      temperature: typeof params.temperature === "number" ? params.temperature : 1,
      top_p: typeof params.top_p === "number" ? params.top_p : 0.95,
      max_tokens: typeof params.max_tokens === "number" ? params.max_tokens : 16384,
      chat_template_kwargs: {
        enable_thinking: params.enable_thinking !== false,
        force_nonempty_content: true
      }
    };
    if (Array.isArray(params.tools)) body.tools = params.tools;
    if (typeof params.tool_choice === "string" || (params.tool_choice && typeof params.tool_choice === "object")) body.tool_choice = params.tool_choice;
    const response = await (options.fetchImpl ?? fetch)(`${NVIDIA_NIM_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: context.signal ? AbortSignal.any([context.signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000),
      redirect: "error"
    });
    if (!response.ok) throw new Error(`NVIDIA NIM request failed (HTTP ${response.status}).`);
    const payload = await response.json() as Record<string, any>;
    const message = payload.choices?.[0]?.message;
    const text = typeof message?.content === "string" ? message.content : "";
    const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    if (!text && !toolCalls.length) throw new Error("NVIDIA NIM returned neither text nor tool calls.");
    return {
      output: { text, output: payload, provider: "nvidia", model, providerModel: model, toolCalls, actualUsage: payload.usage, actualCost: null, estimatedCost: null, status: "succeeded" },
      provenance: { provider: "nvidia", model },
      logs: [`Generated text with NVIDIA NIM ${model}`],
      providerUsage: { provider: "nvidia", model, providerModel: model, nodeId: node.id, nodeType: node.type, status: "succeeded", metrics: payload.usage, estimatedCost: null, actualCost: null, pricingSource: "unknown" }
    };
  };
}

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function inputText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return nonempty((value as { text?: unknown }).text);
  return undefined;
}
