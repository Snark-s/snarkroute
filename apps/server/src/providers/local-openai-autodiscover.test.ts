import { describe, expect, it, vi } from "vitest";
import { discoverLocalOpenAiModels, localOpenAiConfigs } from "./local-openai";

describe("existing Ollama models are discovered for subscription-free routing", () => {
  it("registers local Ollama endpoint without downloads or a cloud provider", async () => {
    const configs = localOpenAiConfigs({});
    const ollama = configs.find(config => config.baseUrl === "http://127.0.0.1:11434/v1");
    expect(ollama).toMatchObject({ optionalDiscovery: true });
    const fetchImpl = vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("/api/version") ? { version: "0.30.11" } : {
      object: "list", data: [
        { object: "model", id: "qwen3:8b" },
        { object: "model", id: "qwen2.5-coder:14b" }
      ]
    }), { status: 200 }));
    const models = await discoverLocalOpenAiModels({ config: ollama, fetchImpl: fetchImpl as never });
    expect(models.map(model => model.providerModelId)).toEqual(["qwen3:8b", "qwen2.5-coder:14b"]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1][0]).toContain("127.0.0.1:11434/v1/models");
  });
  it("an offline Ollama endpoint does not masquerade as a usable model", async () => {
    const ollama=localOpenAiConfigs({}).find(config=>config.optionalDiscovery)!;
    const models=await discoverLocalOpenAiModels({config:ollama,fetchImpl:vi.fn(async()=>{throw new Error("offline")}) as never});
    expect(models).toEqual([]);
  });
});
