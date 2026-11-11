import { describe, expect, it, vi } from "vitest";
import { createStableDiffusionClient } from "../src/index";

describe("AUTOMATIC1111 transport", () => {
  it("posts txt2img with the selected checkpoint override and decodes the image", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ images: [Buffer.from("png").toString("base64")], info: "{\"seed\":42}" }), { status: 200 }));
    const client = createStableDiffusionClient({ baseUrl: "http://127.0.0.1:7860", fetchImpl: fetchImpl as typeof fetch });
    const result = await client.txt2img({ prompt: "owl", model: "actual checkpoint.safetensors", width: 512, height: 384 });
    expect(fetchImpl).toHaveBeenCalledWith("http://127.0.0.1:7860/sdapi/v1/txt2img", expect.objectContaining({ method: "POST" }));
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body));
    expect(body.override_settings.sd_model_checkpoint).toBe("actual checkpoint.safetensors");
    expect(Buffer.from(result.images[0])).toEqual(Buffer.from("png"));
    expect(result.info).toEqual({ seed: 42 });
  });
});
