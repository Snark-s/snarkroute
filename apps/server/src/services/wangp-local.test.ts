import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  callWangpTool, closeWangpSession, listWangpTextToVideoModels, missingWangpInstallation, missingWangpTools,
  resetWangpStatusCacheForTests, resolveWangpMediaPath, wangpChildEnv, wangpConfig, wangpLaunchArgs,
  wangpOutputRoots, wangpResultMediaPaths, wangpSessionActive, wangpWeightsReady, withWangpSession,
  type WangpSession
} from "./wangp-local";

type ToolAnswer = { structuredContent?: unknown; content?: Array<{ type: string; text?: string }>; isError?: boolean };

function fakeSession(answers: Record<string, ToolAnswer | ToolAnswer[]>, tools = ["wangp_models", "wangp_model", "wangp_validate", "wangp_generate"]) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const session = {
    pid: 4242,
    tools,
    version: "1.30.0",
    apiVersion: "2.1",
    client: {
      callTool: async ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) => {
        calls.push({ name, args });
        const answer = answers[name];
        const value = Array.isArray(answer) ? answer[Math.min(calls.filter(call => call.name === name).length - 1, answer.length - 1)] : answer;
        if (!value) throw new Error(`unexpected tool ${name}`);
        return value;
      }
    }
  } as unknown as WangpSession;
  return { session, calls };
}

afterEach(async () => {
  await closeWangpSession();
  resetWangpStatusCacheForTests();
  vi.unstubAllEnvs();
});

describe("WanGP launch contract", () => {
  it("starts offline over stdio on API 2.1, with no port and no output override", () => {
    expect(wangpLaunchArgs()).toEqual([expect.stringMatching(/scripts[\\/]wangp-stdio\.py$/), "--offline", "--mcp", "--mcp-transport", "stdio", "--mcp-api-version", "2.1"]);
  });

  it("reports a missing installation instead of guessing", () => {
    const config = { ...wangpConfig(), python: join(tmpdir(), "no-such-python.exe"), script: join(tmpdir(), "no-such-wgp.py") };
    expect(missingWangpInstallation(config)).toContain("Python WanGP не найден");
  });

  it("refuses a WanGP whose MCP contract lacks the tools this integration calls", () => {
    expect(missingWangpTools(["wangp_models", "wangp_model"])).toEqual(["wangp_validate", "wangp_generate"]);
    expect(missingWangpTools(["wangp_models", "wangp_model", "wangp_validate", "wangp_generate", "wangp_io"])).toEqual([]);
  });

  it("gives the child no network tokens and keeps Hugging Face offline", () => {
    const env = wangpChildEnv({ root: "Y:/Приложения/WanGP" }, { PATH: "C:/Windows", HF_TOKEN: "secret", ANTHROPIC_API_KEY: "secret", COMFYUI_MODELS: "C:/comfy" } as NodeJS.ProcessEnv);
    expect(env.HF_HUB_OFFLINE).toBe("1");
    expect(env.PATH).toBe("C:/Windows");
    expect(Object.keys(env)).not.toContain("HF_TOKEN");
    expect(Object.keys(env)).not.toContain("ANTHROPIC_API_KEY");
    expect(Object.keys(env)).not.toContain("COMFYUI_MODELS");
  });
});

describe("WanGP session lifetime", () => {
  it("starts one child for concurrent users and ends it when the probe asked not to keep it", async () => {
    vi.stubEnv("WANGP_ROOT", process.cwd());
    let opened = 0;
    let closed = 0;
    const open = async () => {
      opened += 1;
      return { ...fakeSession({}).session, close: async () => { closed += 1; } } as never;
    };
    const seen: boolean[] = [];
    await Promise.all([
      withWangpSession(async () => { seen.push(wangpSessionActive()); }, { deps: { open } }),
      withWangpSession(async () => { seen.push(wangpSessionActive()); }, { deps: { open }, keepAlive: false })
    ]);
    expect(opened).toBe(1);
    expect(seen).toEqual([true, true]);
    expect(closed).toBe(1);
    expect(wangpSessionActive()).toBe(false);
  });

  it("refuses a cancelled request before starting anything", async () => {
    vi.stubEnv("WANGP_ROOT", process.cwd());
    const controller = new AbortController();
    controller.abort();
    const open = vi.fn();
    await expect(withWangpSession(async () => "x", { signal: controller.signal, deps: { open: open as never } })).rejects.toThrow("отменён");
    expect(open).not.toHaveBeenCalled();
  });

  it("ends the child process when the gateway cancels a running generation", async () => {
    vi.stubEnv("WANGP_ROOT", process.cwd());
    let closed = 0;
    const open = async () => ({ ...fakeSession({}).session, close: async () => { closed += 1; } } as never);
    const controller = new AbortController();
    await withWangpSession(async () => {
      controller.abort();
      await new Promise(resolve => setImmediate(resolve));
    }, { signal: controller.signal, deps: { open } });
    expect(closed).toBe(1);
  });
});

describe("WanGP tool answers", () => {
  it("raises a tool error as an error, never as a result", async () => {
    const { session } = fakeSession({ wangp_generate: { isError: true, content: [{ type: "text", text: "Model checkpoint missing" }] } });
    await expect(callWangpTool(session, "wangp_generate", {})).rejects.toThrow("Model checkpoint missing");
  });

  it("refuses an unstructured answer instead of inventing a result", async () => {
    const { session } = fakeSession({ wangp_models: { content: [{ type: "text", text: "WanGP is starting" }] } });
    await expect(callWangpTool(session, "wangp_models", {})).rejects.toThrow("неструктурированный");
  });

  it("reads weight readiness from wangp_validate without loading anything", async () => {
    const { session, calls } = fakeSession({
      wangp_validate: [
        { structuredContent: { valid: true, submitted: false, tasks: [{ availability: { status: "missing", available: false } }] } },
        { structuredContent: { valid: true, submitted: false, tasks: [{ availability: { status: "complete", available: true } }] } }
      ]
    });
    expect(await wangpWeightsReady(session, "t2v_1.3B")).toEqual({ ready: false, supported: true, status: "missing", reason: "веса не скачаны" });
    expect(await wangpWeightsReady(session, "t2v_1.3B")).toEqual({ ready: true, supported: true, status: "complete" });
    expect(calls[0].args).toMatchObject({ detail: "summary", settings: { model_type: "t2v_1.3B" } });
  });

  it("keeps WanGP's own words when it refuses a model that demands reference media", async () => {
    const { session } = fakeSession({
      wangp_validate: { structuredContent: { valid: false, tasks: [], diagnostics: [{ severity: "error", message: "This model requires exactly one image_refs input." }] } }
    });
    expect(await wangpWeightsReady(session, "hunyuan_avatar")).toEqual({ ready: false, supported: false, reason: "This model requires exactly one image_refs input." });
  });
});

describe("WanGP live model discovery", () => {
  it("asks for text-to-video models, follows the cursor and drops WanGP's nearest matches", async () => {
    const { session, calls } = fakeSession({
      wangp_models: [
        { structuredContent: { models: [
          { model_type: "t2v_1.3B", name: "Wan2.1 Text2video 1.3B", resolution_budget: 2088960, frames_minimum: 5, frames_maximum: 97, frames_steps: 4 },
          { model_type: "animate2", name: "Animate", missing_capabilities: ["text_to_video"] }
        ], has_more: true, next_cursor: "page-2" } },
        { structuredContent: { models: [{ model_type: "hunyuan_1_5_480_t2v", name: "Hunyuan 480p" }], has_more: false } }
      ]
    });
    const models = await listWangpTextToVideoModels(session);
    expect(models.map(model => model.modelType)).toEqual(["t2v_1.3B", "hunyuan_1_5_480_t2v"]);
    expect(models[0]).toMatchObject({ resolutionBudget: 2088960, framesMaximum: 97, framesSteps: 4 });
    expect(calls[0].args).toMatchObject({ action: "search", arguments: { filters: { main_output: "video", capabilities: ["text_to_video"] }, preferences: { speed: "fast", size: "smaller" } } });
    expect(calls[1].args).toMatchObject({ arguments: { cursor: "page-2" } });
  });
});

describe("WanGP result files", () => {
  it("resolves @outputs paths inside the owner's own output folder and refuses anything else", async () => {
    const root = await mkdtemp(join(tmpdir(), "wangp-root-"));
    await mkdir(join(root, "outputs"), { recursive: true });
    await writeFile(join(root, "outputs", "clip.mp4"), "video");
    await writeFile(join(root, "secret.mp4"), "video");
    await writeFile(join(root, "wgp_config.json"), JSON.stringify({ save_path: "outputs" }), "utf8");
    vi.stubEnv("WANGP_ROOT", root);
    const config = wangpConfig();

    expect(wangpOutputRoots(config)).toEqual([join(root, "outputs")]);
    expect(resolveWangpMediaPath("@outputs/clip.mp4", config)).toBe(join(root, "outputs", "clip.mp4"));
    expect(resolveWangpMediaPath("@outputs/../secret.mp4", config)).toBeUndefined();
    expect(resolveWangpMediaPath("@outputs/missing.mp4", config)).toBeUndefined();

    const job = { status: "done", result: { success: true, gallery_items: [{ path: "@outputs/clip.mp4", media_type: "video" }] } };
    expect(wangpResultMediaPaths(job, config)).toEqual([join(root, "outputs", "clip.mp4")]);
  });
});
