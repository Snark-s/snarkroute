import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { codexListModels } from "../services/codex-cli";
import { selectAutomaticModel, type AdvancedModel } from "./advanced-executors";
import { CodexExecutor, type ExecutorRunContext } from "./executors";
import type { AgentTask } from "./types";

const model = (id: string, available = true, extra: Partial<AdvancedModel> = {}): AdvancedModel => ({ id, label: id, efforts: [], available, ...extra });
/** The live list as the CLI reports it: the "no -m flag" alias first, then the real models. */
const cliDefault = model("default", true, { cliDefault: true });

/** A `codex debug models` run: one JSON answer on stdout, then exit 0. */
const stubModelList = (payload: unknown) => ((command: string, args: string[]) => {
  const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; exitCode: number | null; kill: () => boolean };
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
  child.kill = () => true;
  setImmediate(() => {
    if (args.join(" ") === "debug models") child.stdout.write(JSON.stringify(payload));
    child.stdout.end(); child.exitCode = 0; child.emit("close", 0);
  });
  return child;
}) as unknown as typeof import("node:child_process").spawn;

/**
 * The live catalog is the CLI's own list: a model the account cannot use is marked `hide` and never
 * reaches SnarkRoute, so automatic selection cannot pick it. Shape as `codex debug models` 0.149.0 reports it.
 */
describe("live Codex model catalog (D-28 filter)", () => {
  const payload = { models: [
    { slug: "gpt-5.6-luna", display_name: "GPT-5.6 Luna", visibility: "list", priority: 20, supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }], default_reasoning_level: "medium" },
    { slug: "gpt-5.6-sol", display_name: "GPT-5.6 Sol", visibility: "hide", priority: 10 },
    { slug: "gpt-5.6-terra", display_name: "GPT-5.6 Terra", visibility: "hide", priority: 15 },
    { slug: "gpt-reserve", display_name: "Reserve", visibility: "hide", priority: 90 },
    { slug: "codex-auto-review", display_name: "Auto review", visibility: "hide", priority: 95 },
  ] };

  it("lists only the models the CLI shows and keeps their real efforts", async () => {
    const models = await codexListModels({ command: "codex", spawnImpl: stubModelList(payload) });
    expect(models.map(item => item.slug)).toEqual(["gpt-5.6-luna"]);
    expect(models[0]).toMatchObject({ displayName: "GPT-5.6 Luna", reasoningLevels: ["low", "medium"], defaultReasoningLevel: "medium" });
  });

  it("gives automatic work only what the live list really offers", async () => {
    const live = (await codexListModels({ command: "codex", spawnImpl: stubModelList(payload) }))
      .map((item): AdvancedModel => ({ id: item.slug, label: item.displayName, efforts: item.reasoningLevels ?? [], available: true }));
    expect(selectAutomaticModel(live, "normal")?.id).toBe("gpt-5.6-luna");
    // Nothing stronger is in the account's list today: the selection does not invent a hidden slug.
    expect(selectAutomaticModel(live, "strong")?.id).toBe("gpt-5.6-luna");
  });
});

describe("automatic Codex model selection", () => {
  it("uses live Luna for normal automatic work", () => {
    expect(selectAutomaticModel([model("gpt-5.6-sol"), model("gpt-5.6-luna"), model("gpt-reserve")], "normal")?.id).toBe("gpt-5.6-luna");
  });

  it("uses the strongest suitable live model for high work and ignores reserve/review entries", () => {
    expect(selectAutomaticModel([model("gpt-5.6-luna"), model("gpt-5.6-terra"), model("codex-auto-review"), model("gpt-reserve")], "strong")?.id).toBe("gpt-5.6-terra");
  });

  it("falls back to another available model when the preferred family is closed", () => {
    expect(selectAutomaticModel([model("gpt-5.6-luna", false), model("gpt-5.6-terra")], "normal")?.id).toBe("gpt-5.6-terra");
    expect(selectAutomaticModel([model("gpt-5.6-luna", false)], "strong")).toBeUndefined();
  });

  // Live catalog on 22.12.2026: only the CLI-default alias and Luna are available. The default alias is the
  // owner's "no -m flag" choice, not a model name: selecting it would run `codex exec -m default` and fail.
  it("never selects the CLI-default alias, on either tier", () => {
    expect(selectAutomaticModel([cliDefault, model("gpt-5.6-luna")], "strong")?.id).toBe("gpt-5.6-luna");
    expect(selectAutomaticModel([cliDefault, model("gpt-5.6-luna")], "normal")?.id).toBe("gpt-5.6-luna");
    expect(selectAutomaticModel([cliDefault], "normal")).toBeUndefined();
    expect(selectAutomaticModel([cliDefault], "strong")).toBeUndefined();
  });

  it("treats a closed catalog as no choice at all", () => {
    expect(selectAutomaticModel([], "normal")).toBeUndefined();
    expect(selectAutomaticModel([model("gpt-5.6-luna", false), cliDefault], "normal")).toBeUndefined();
  });
});

describe("CodexExecutor model resolution", () => {
  const task = (over: Partial<AgentTask> = {}) => ({ id: "t-test", spec: { permissions: { shell: "none", fileWrite: false, network: false } }, ...over }) as unknown as AgentTask;
  const context = (over: Partial<ExecutorRunContext> = {}): ExecutorRunContext => ({
    task: task(), prompt: "p", brief: "b", env: {}, signal: new AbortController().signal, timeoutMs: 1000, maxTurns: 1,
    log: () => {}, onPid: () => {}, ...over,
  });

  /** Runs the adapter against a stub CLI and reports the model it actually asked for. */
  const askedModel = async (ctx: ExecutorRunContext, catalog: AdvancedModel[] | (() => Promise<AdvancedModel[]>), configured?: string) => {
    let asked: string | undefined | "unset" = "unset";
    const executor = new CodexExecutor({
      auth: async () => ({ installed: true, loggedIn: true, subscription: true, checkedAt: new Date().toISOString() }),
      model: () => configured,
      modelCatalog: typeof catalog === "function" ? catalog : async () => catalog,
      run: (async (request: { model?: string }) => { asked = request.model; return { ok: true, message: "ok", events: [] }; }) as never,
    });
    await executor.run(ctx);
    return asked;
  };

  const liveCatalog = [cliDefault, model("gpt-5.6-luna")];

  afterEach(() => { delete process.env.AGENT_OPS_CODEX_TOP_MODEL; });

  it("picks Luna for normal automatic work", async () => {
    expect(await askedModel(context(), liveCatalog)).toBe("gpt-5.6-luna");
  });

  it("picks a strong live model when the task itself asks for high quality", async () => {
    const ctx = context({ task: task({ spec: { requirements: { quality: "high" } } as AgentTask["spec"] }) });
    expect(await askedModel(ctx, [cliDefault, model("gpt-5.6-luna"), model("gpt-5.6-sol")])).toBe("gpt-5.6-sol");
  });

  it("picks a strong live model on the ladder's upper rungs but not on the tool rung", async () => {
    const strong = [cliDefault, model("gpt-5.6-luna"), model("gpt-5.6-sol")];
    const rung = (name: string) => context({ task: task({ ladder: { rung: name, at: "" } } as Partial<AgentTask>) });
    expect(await askedModel(rung("stronger"), strong)).toBe("gpt-5.6-sol");
    expect(await askedModel(rung("council"), strong)).toBe("gpt-5.6-sol");
    expect(await askedModel(rung("top"), strong)).toBe("gpt-5.6-sol");
    expect(await askedModel(rung("tool"), strong)).toBe("gpt-5.6-luna");
  });

  // D-28 §4: a manual hand-off always carries the chosen model and is never substituted.
  it("never substitutes the model of a manual hand-off", async () => {
    expect(await askedModel(context({ model: "gpt-5.6-terra" }), liveCatalog)).toBe("gpt-5.6-terra");
    // The owner's explicit choice of the CLI default stays "no -m flag".
    expect(await askedModel(context({ model: "default" }), liveCatalog)).toBeUndefined();
  });

  it("keeps the owner's env models ahead of automatic selection", async () => {
    expect(await askedModel(context(), liveCatalog, "gpt-5.6-terra")).toBe("gpt-5.6-terra");
    process.env.AGENT_OPS_CODEX_TOP_MODEL = "gpt-5.6-sol";
    expect(await askedModel(context({ modelTier: "top" }), liveCatalog)).toBe("gpt-5.6-sol");
  });

  it("runs without -m when the live list offers no concrete model", async () => {
    expect(await askedModel(context(), [cliDefault])).toBeUndefined();
  });

  // An unreadable model list must not change the run into a wrong model: it falls back to the CLI default.
  it("runs without -m when the live model list cannot be read", async () => {
    expect(await askedModel(context(), async () => { throw new Error("codex debug models failed"); })).toBeUndefined();
  });

  // The attempt card reads the run log: the automatic choice has to say which model and why.
  it("writes the automatic choice and its motive into the attempt log", async () => {
    const lines: string[] = [];
    await askedModel(context({ log: line => { lines.push(line); } }), liveCatalog);
    expect(lines.some(line => line.includes("[codex model]") && line.includes("gpt-5.6-luna") && line.includes("обычная работа"))).toBe(true);
    lines.length = 0;
    await askedModel(context({ log: line => { lines.push(line); }, task: task({ ladder: { rung: "stronger", at: "" } } as Partial<AgentTask>) }), [cliDefault, model("gpt-5.6-luna"), model("gpt-5.6-sol")]);
    expect(lines.some(line => line.includes("[codex model]") && line.includes("gpt-5.6-sol") && line.includes("ступень stronger"))).toBe(true);
    // A manual hand-off is not an automatic choice and must not claim one.
    lines.length = 0;
    await askedModel(context({ log: line => { lines.push(line); }, model: "gpt-5.6-terra" }), liveCatalog);
    expect(lines.some(line => line.includes("[codex model]"))).toBe(false);
  });

  it("asks the catalog only when no explicit model is set", async () => {
    let calls = 0;
    await askedModel(context({ model: "gpt-5.6-terra" }), async () => { calls += 1; return liveCatalog; });
    expect(calls).toBe(0);
  });
});
