import { describe, it, expect, vi } from "vitest";
import { callHfZeroGpu, hfZeroGpuStatus, parseGradioSse, safeHfFileUrl, HfZeroGpuError } from "./hf-zerogpu";

const event = "0e2d6bcd68f24d38b243df4331176ca7";
function eventStream(data: unknown) {
  return new Response("event: complete\ndata: " + JSON.stringify(data) + "\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
}
function mockedFetch(output: unknown) {
  return vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ event_id: event }), { status: 200 }))
    .mockResolvedValueOnce(eventStream(output));
}

describe("Hugging Face ZeroGPU safe provider", () => {
  it("defines one shared anonymous quota and approved models", () => {
    const state = hfZeroGpuStatus(0);
    expect(state.authentication).toBe("anonymous-only");
    expect(state.apiCost).toBe(0);
    expect(state.spaces).toHaveLength(2);
    expect(state.quotaScope).toContain("shared");
  });
  it("blocks unapproved remote download URLs to prevent SSRF", () => {
    expect(() => safeHfFileUrl("evil.com", "/gradio_api/file=/tmp/test.mp4")).toThrow();
    expect(() => safeHfFileUrl("lakonik-pi-h3.hf.space", "http://127.0.0.1/gradio_api/file=/tmp/x")).toThrow();
    expect(() => safeHfFileUrl("lakonik-pi-h3.hf.space", "https://evil.com/gradio_api/file=/tmp/x")).toThrow();
    expect(() => safeHfFileUrl("lakonik-pi-h3.hf.space", "/private")).toThrow();
    expect(safeHfFileUrl("lakonik-pi-h3.hf.space", "/gradio_api/file=/tmp/gradio/result.mp4")).toBe("https://lakonik-pi-h3.hf.space/gradio_api/file=/tmp/gradio/result.mp4");
  });
  it("parses a real Gradio SSE completed response", () => {
    expect(parseGradioSse("event: complete\ndata: [1,2]\n\n")).toEqual([1, 2]);
    expect(() => parseGradioSse("event: generating\ndata: {}")).toThrow();
  });
  it("submits pi-H3 text-to-video using explicit free parameters, then reads output URL", async () => {
    const mocked = mockedFetch([{ video_url: "/gradio_api/file=/tmp/gradio/output.mp4", info: "2 steps", seed: 23 }]);
    const result = await callHfZeroGpu("pi-h3", "mechanical beetle", { seed: 23, steps: 2 }, { fetcher: mocked as unknown as typeof fetch, now: () => 0 });
    expect(result.media).toBe("video");
    expect(result.seed).toBe(23);
    expect(result.url).toBe("https://lakonik-pi-h3.hf.space/gradio_api/file=/tmp/gradio/output.mp4");
    expect(mocked).toHaveBeenCalledTimes(2);
    const sent = JSON.parse((mocked.mock.calls[0][1] as RequestInit).body as string);
    expect(sent.data).toEqual(["mechanical beetle", 23, false, "", "", "16:9", 0.42, 5, 2, true]);
    const headers = (mocked.mock.calls[0][1] as RequestInit).headers as Record<string,string>;
    expect(headers.Authorization).toBeUndefined();
  });
  it("submits FLUX.2 image via its own approved Space", async () => {
    const mocked = mockedFetch([{ path: "/tmp/gradio/result.webp", url: "/gradio_api/file=/tmp/gradio/result.webp" }, 42]);
    const result = await callHfZeroGpu("flow-dppo-flux2", "moonlit marble", { seed: 42, width: 512, height: 512 }, { fetcher: mocked as unknown as typeof fetch, now: () => 0 });
    expect(result.media).toBe("image");
    expect(result.url).toContain("flow-dppo-flux2.hf.space/gradio_api/file=");
    const sent = JSON.parse((mocked.mock.calls[0][1] as RequestInit).body as string);
    expect(sent.data).toEqual(["moonlit marble", 42, false, 12, 4, 512, 512]);
  });
  it("does not retry after guest quota exhaustion and shares cooldown", async () => {
    const mocked = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ event_id: event }), { status: 200 }))
      .mockResolvedValueOnce(new Response("event: error\ndata: " + JSON.stringify({error:"You have exceeded your ZeroGPU runs limit."}) + "\n", { status: 200 }));
    await expect(callHfZeroGpu("pi-h3", "quiet scene", {}, { fetcher: mocked as unknown as typeof fetch }))
      .rejects.toMatchObject({ code: "QUOTA_EXHAUSTED" } satisfies Partial<HfZeroGpuError>);
    const other = vi.fn();
    await expect(callHfZeroGpu("flow-dppo-flux2", "another scene", {}, { fetcher: other as unknown as typeof fetch }))
      .rejects.toMatchObject({ code: "QUOTA_EXHAUSTED" });
    expect(other).not.toHaveBeenCalled();
    expect(mocked).toHaveBeenCalledTimes(2);
    expect(hfZeroGpuStatus().availableForSubmission).toBe(false);
  });
});
