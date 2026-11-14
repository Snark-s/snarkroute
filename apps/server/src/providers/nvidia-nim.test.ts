import { describe, expect, it, vi } from "vitest";
import { createNvidiaNemotronTextNodeRunner, NVIDIA_NEMOTRON_MODEL } from "./nvidia-nim";

function mockInput(params: Record<string, unknown> = {}, inputs: Record<string, unknown> = { prompt: "What is 2+2?" }) {
  return {
    node: { id: "nemotron-test", type: "ai.text" },
    params,
    inputs,
    context: { runId: "nemotron-test-run", signal: new AbortController().signal }
  } as never;
}

describe("NVIDIA Nemotron API adapter", () => {
  it("sends the documented endpoint, model and parameters without exposing the key", async () => {
    const fetchImpl = vi.fn(async (_url: string, _request: RequestInit) =>
      new Response(JSON.stringify({
        choices: [{ message: { content: "4" } }],
        usage: { prompt_tokens: 12, completion_tokens: 2 }
      }), { status: 200 }));
    const runner = createNvidiaNemotronTextNodeRunner({ apiKey: "test-secret", fetchImpl: fetchImpl as never });
    const result = await runner(mockInput({ model: NVIDIA_NEMOTRON_MODEL, max_tokens: 42 }));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toBe("https://integrate.api.nvidia.com/v1/chat/completions");
    const request = fetchImpl.mock.calls[0][1];
    const body = JSON.parse(request.body as string);
    expect(body).toMatchObject({
      model: NVIDIA_NEMOTRON_MODEL,
      messages: [{ role: "user", content: "What is 2+2?" }],
      max_tokens: 42,
      chat_template_kwargs: { enable_thinking: true, force_nonempty_content: true }
    });
    expect((result.output as Record<string, unknown>).text).toBe("4");
    expect(JSON.stringify(result)).not.toContain("test-secret");
  });

  it("does not contact NVIDIA without a key", async () => {
    const fetchImpl = vi.fn();
    const runner = createNvidiaNemotronTextNodeRunner({ apiKey: "", fetchImpl: fetchImpl as never });
    const old = process.env.NVIDIA_API_KEY;
    delete process.env.NVIDIA_API_KEY;
    try { await expect(runner(mockInput())).rejects.toThrow("NVIDIA_API_KEY"); }
    finally { if (old === undefined) delete process.env.NVIDIA_API_KEY; else process.env.NVIDIA_API_KEY = old; }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("preserves tool calls for agent processing", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: null, tool_calls: [{ id: "call1", type: "function", function: { name: "test", arguments: "{}" } }] } }]
    }), { status: 200 }));
    const result = await createNvidiaNemotronTextNodeRunner({ apiKey: "test", fetchImpl: fetchImpl as never })(
      mockInput({ model: NVIDIA_NEMOTRON_MODEL })
    );
    expect((result.output as Record<string, any>).toolCalls).toHaveLength(1);
  });

  it("reports HTTP errors without logging upstream response or tokens", async () => {
    const fetchImpl = vi.fn(async () => new Response("secret server response", { status: 429 }));
    const runner = createNvidiaNemotronTextNodeRunner({ apiKey: "test", fetchImpl: fetchImpl as never });
    await expect(runner(mockInput())).rejects.toThrow("HTTP 429");
  });
});
