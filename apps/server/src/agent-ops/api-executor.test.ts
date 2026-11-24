import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApiAgentExecutor, apiFailureClass, parsePlan } from "./api-executor";
import type { ApiReviewerModel, ApiTextCall } from "./api-reviewer";
import { WorkspaceTools } from "./workspace-tools";

const freeModel: ApiReviewerModel = { provider: "openrouter", providerModelId: "free/model:free", displayName: "Free", family: "deepseek", tier: "free", contextTokens: 64_000 };
const paidModel: ApiReviewerModel = { provider: "openrouter", providerModelId: "paid/model", displayName: "Paid", family: "gpt", tier: "paid", contextTokens: 64_000,
  pricing: { status: "fresh", currency: "USD", unit: "token", pricing: { prompt: "0.000001", completion: "0.000002" } } };
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

const task = (permissions: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ id: "t-1", agentId: "a", attempts: [{ n: 1 }], spec: { goal: "x", permissions, checks: [] }, ...extra }) as never;
const context = (workdir: string, t = task()) => ({ task: t, workdir, prompt: "Замени слово", brief: "", env: {}, signal: new AbortController().signal, timeoutMs: 60_000, maxTurns: 10, log: () => undefined, onPid: () => undefined }) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const scripted = (answers: string[]): ApiTextCall & { calls: number } => { const call = (async () => ({ ok: true, text: answers[Math.min(call.calls++, answers.length - 1)], costUsd: 0.001 })) as unknown as ApiTextCall & { calls: number }; call.calls = 0; return call; };
const spend = (granted = true) => { const log: string[] = []; return { log, reserve: async (_p: string, usd: number | undefined) => { log.push(`reserve:${usd}`); return granted && usd !== undefined ? { granted: true, id: "r1" } : { granted: false, reason: "нет лимита" }; }, settle: async (_id: string, outcome: string) => { log.push(`settle:${outcome}`); } }; };

async function workspace() { const dir = await mkdtemp(join(tmpdir(), "api-exec-")); dirs.push(dir); await writeFile(join(dir, "a.txt"), "hello world\n"); await writeFile(join(dir, ".env"), "SECRET=1"); return dir; }

describe("API executor tool loop", () => {
  it("reads and edits a workspace file, then finishes; the run is contained", async () => {
    const dir = await workspace();
    const runText = scripted([
      JSON.stringify({ actions: [{ tool: "read", arguments: { path: "a.txt" } }], done: false, summary: "читаю" }),
      JSON.stringify({ actions: [{ tool: "replace", arguments: { path: "a.txt", old: "world", new: "SnarkRoute" } }], done: true, summary: "a.txt: world → SnarkRoute" })
    ]);
    const tools: string[] = [], models: unknown[] = [];
    const executor = new ApiAgentExecutor("free", { models: async () => [freeModel, paidModel], runText, spend: spend() });
    const outcome = await executor.run({ ...context(dir), onToolCall: async (call: { tool: string }) => { tools.push(call.tool); }, onModelCall: async (call: unknown) => { models.push(call); } } as never);
    expect(outcome).toMatchObject({ ok: true, summary: "a.txt: world → SnarkRoute", externalEffects: "none", model: "free/model:free" });
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("hello SnarkRoute\n");
    expect(tools).toEqual(["workspace.read", "workspace.replace"]);
    expect(models).toHaveLength(4);
  });

  it("refuses paths outside the workspace, .env and tools the contract does not grant", async () => {
    const dir = await workspace();
    const tools = new WorkspaceTools(dir, task({ fileWrite: false, shell: "none" }));
    await expect(tools.invoke("read", { path: "../outside.txt" })).rejects.toThrow("вне рабочей папки");
    await expect(tools.invoke("read", { path: ".env" })).rejects.toThrow(".env");
    await expect(tools.invoke("write", { path: "b.txt", content: "x" })).rejects.toThrow("не разрешён");
    await expect(tools.invoke("run_check", { index: 0 })).rejects.toThrow("не разрешён");
    expect(await tools.invoke("search", { pattern: "hello" })).toMatchObject({ hits: ["a.txt:1: hello world"] });
  });

  it("parses fenced or chatty JSON answers", () => {
    expect(parsePlan('```json\n{"actions":[],"done":true,"summary":"ok"}\n```')).toMatchObject({ done: true, summary: "ok" });
    expect(parsePlan('Вот ответ: {"actions":[],"done":false,"summary":"s"} конец')).toMatchObject({ done: false });
    expect(parsePlan("не json")).toBeUndefined();
  });

  it("tells a gateway policy refusal from a provider quota", () => {
    expect(apiFailureClass("No confirmed free route is available for openrouter/x:free. Paid or unknown-cost inference requires explicit permission. No credits were charged.")).toBe("model_unavailable");
    expect(apiFailureClass("429 Too Many Requests")).toBe("rate_limited");
    expect(apiFailureClass("Insufficient credits on the account")).toBe("quota_exhausted");
    expect(apiFailureClass("socket hang up")).toBe("process");
  });
});

describe("free model rotation", () => {
  it("moves to the next free model when one is rate-limited upstream, within the same attempt", async () => {
    const dir = await workspace();
    const seen: string[] = [];
    const runText = (async (target: { providerModelId: string }) => { seen.push(target.providerModelId);
      return target.providerModelId === "free/model:free" ? { ok: false, error: "OpenRouter request failed (429). temporarily rate-limited upstream" }
        : { ok: true, text: JSON.stringify({ actions: [], done: true, summary: "готово" }) }; }) as never;
    const other = { ...freeModel, providerModelId: "other/model:free", family: "other:x" };
    const outcome = await new ApiAgentExecutor("free", { models: async () => [freeModel, other], runText, spend: spend() }).run(context(dir));
    expect(outcome).toMatchObject({ ok: true, model: "other/model:free" });
    expect(seen).toEqual(["free/model:free", "other/model:free"]);
  });
});

describe("free models that answer with no text (20.11.2026)", () => {
  it("move to the next model, and when every one is cooling the attempt is a wait, not a failed approach", async () => {
    const dir = await workspace();
    const empty = { ...freeModel, providerModelId: "empty/one:free" }, busy = { ...freeModel, providerModelId: "busy/two:free" };
    const runText = (async (target: { providerModelId: string }) => target.providerModelId === "empty/one:free"
      ? { ok: false, error: 'OpenRouter model "empty/one:free" did not return text. No credits were charged.' }
      : { ok: false, error: "OpenRouter request failed (429)." }) as never;
    const outcome = await new ApiAgentExecutor("free", { models: async () => [empty, busy], runText, spend: spend() }).run(context(dir));
    expect(outcome).toMatchObject({ ok: false, failureClass: "rate_limited" });
    expect(outcome.resetsAt).toBeTruthy();
    expect(outcome.message).toContain("Все бесплатные модели");
    expect(apiFailureClass('OpenRouter model "x" did not return text. No credits were charged.')).toBe("model_unavailable");
    // 24.11.2026: goal 14's step burned four attempts on this one.
    expect(apiFailureClass("Model is not available through OpenRouter. No credits were charged.")).toBe("model_unavailable");
  });
});

describe("paid API executor (D-17)", () => {
  const done = JSON.stringify({ actions: [], done: true, summary: "итог" });

  it("does not call a model below ladder rung 3", async () => {
    const dir = await workspace(), runText = scripted([done]), money = spend();
    const outcome = await new ApiAgentExecutor("paid", { models: async () => [paidModel], runText, spend: money }).run(context(dir));
    expect(outcome).toMatchObject({ ok: false, failureClass: "model_unavailable" });
    expect(runText.calls).toBe(0);
    expect(money.log).toEqual([]);
  });

  it("reserves before each turn and settles after; a refused reservation means no call", async () => {
    const dir = await workspace();
    const ok = spend(), runText = scripted([done]);
    const outcome = await new ApiAgentExecutor("paid", { models: async () => [paidModel], runText, spend: ok }).run(context(dir, task({}, { ladder: { rung: "top", at: "now" } })));
    expect(outcome).toMatchObject({ ok: true, providerCostUsd: 0.001 });
    expect(ok.log[0]).toMatch(/^reserve:0\.0/);
    expect(ok.log[1]).toBe("settle:spent");
    const refused = spend(false), idle = scripted([done]);
    const no = await new ApiAgentExecutor("paid", { models: async () => [paidModel], runText: idle, spend: refused }).run(context(dir, task({}, { ladder: { rung: "council", at: "now" } })));
    expect(no).toMatchObject({ ok: false, failureClass: "model_unavailable" });
    expect(idle.calls).toBe(0);
  });

  it("never offers a paid model without a price", async () => {
    const executor = new ApiAgentExecutor("paid", { models: async () => [{ ...paidModel, pricing: undefined }], runText: scripted([done]), spend: spend() });
    expect((await executor.probe(true)).installed).toBe(false);
  });
});
