import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BuzhaExecutor, type BuzhaApiPickContext, type BuzhaTextResult } from "./executor";
import { rankBuzhaApiCandidates, type BuzhaApiModelCandidate } from "./api-model-policy";
import { BuzhaTools, BUZHA_TOOLS } from "./tools";
import { AgentRegistry } from "../agent-ops/agents";
import { AgentOpsStore } from "../agent-ops/store";
import { ProviderSpendService, type ProviderSpendState } from "../agent-ops/provider-spend";
import type { LadderRung } from "../agent-ops/ladder";
import type { AgentTask, ModelCall, TaskSpec } from "../agent-ops/types";

/**
 * D-17: Buzha's own JSON tool loop on a model of the shared catalog, used only once the quota ledger closed both of
 * her subscriptions. The loop, the tools and the effects journal are the same ones her subscription roles use; what
 * this file proves is the money and the ladder around every provider round (requirements 1–3, 6 of the task).
 */

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });

/** The shared catalog as the semantic selector hands it over; Buzha keeps no second registry (D-06, D-10). */
const catalog: BuzhaApiModelCandidate[] = [
  { provider: "openrouter", providerModelId: "free/tools-8b", displayName: "Free Tools 8B", costTier: "free", exposed: true },
  { provider: "openai", providerModelId: "paid/strong", displayName: "Paid Strong", costTier: "paid", exposed: true, estimatedCallUsd: 0.05 }
];

async function fixture(options: { catalog?: BuzhaApiModelCandidate[]; rung?: LadderRung; subscriptionUsable?: boolean; weeklyLimitUsd?: number; costUsd?: number; consumeLimitUsd?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "buzha-api-")); dirs.push(dir);
  const workspace = join(dir, "work"); await mkdir(workspace);
  const store = new AgentOpsStore(join(dir, "store"));
  const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 9) });
  const spend = new ProviderSpendService({ store });
  if (options.weeklyLimitUsd !== undefined) await spend.setLimit(registry.owner("api-test"), "openai", { amount: options.weeklyLimitUsd, currency: "USD" });
  const entries = options.catalog ?? catalog;
  const subscriptionUsable = options.subscriptionUsable ?? false;
  // Same shape as pickBuzhaApiModel in agent-ops/index.ts: the policy decides, the picker only reads the catalog.
  const pick = vi.fn(async (_tier: "local" | "codex" | "claude" | "api", _prompt: string, apiContext?: BuzhaApiPickContext) => {
    // A paid candidate carries the provider's own weekly remainder, exactly as pickBuzhaApiModel reads it.
    const candidates = await Promise.all(entries.map(async candidate => candidate.costTier === "paid"
      ? { ...candidate, providerWeeklyRemainingUsd: await spend.remainingUsd(candidate.provider) } : candidate));
    const admitted = rankBuzhaApiCandidates({ candidates, rung: apiContext?.rung ?? "tool", subscriptionUsable: apiContext?.subscriptionUsable ?? true })
      .find(candidate => candidate.eligible);
    // Another holder of the same weekly limit takes it between the routing decision and the call.
    if (admitted && options.consumeLimitUsd !== undefined) await spend.reserve(admitted.provider, options.consumeLimitUsd, { purpose: "Другая задача лестницы", taskId: "t-other" });
    return admitted ?{ provider: admitted.provider, providerModelId: admitted.providerModelId, displayName: admitted.displayName, runtimeId: "", contextTokens: 100000, costTier: admitted.costTier, estimatedCallUsd: admitted.estimatedCallUsd } : undefined;
  });
  const runText = vi.fn(async (): Promise<BuzhaTextResult> => ({ ok: true, actualModel: "served/model", text: JSON.stringify({
    actions: [{ tool: "workspace_write", arguments: { path: "answer.md", content: "Проверено на API-модели общего каталога." } }], done: true, summary: "Ответ записан" }), ...(options.costUsd !== undefined ? { costUsd: options.costUsd } : {}) }));
  const tools = new BuzhaTools({ bridge: async () => ({ status: "ok" }) });
  const adapter = new BuzhaExecutor("api", { model: pick, runText, tools, memory: async () => ({ identity: "Бужа", model: "auto", messages: [], jobs: [], tasks: [] }),
    subscriptionUsable: () => subscriptionUsable, spend });
  const spec: TaskSpec = { actor: "buzha", goal: "Прочитай состояние моста и запиши ответ", tools: BUZHA_TOOLS, workspace,
    permissions: { fileWrite: true, shell: "tests", network: false }, requirements: { kind: "agent_tool", quality: "high" } };
  const modelCalls: ModelCall[] = [];
  const task = { id: "t-api-test", agentId: "app:buzha", spec, workdir: workspace, attempts: [{ n: 1 }], ...(options.rung ? { ladder: { rung: options.rung, at: new Date().toISOString() } } : {}) } as unknown as AgentTask;
  const run = () => adapter.run({ task, prompt: spec.goal, brief: "", workdir: workspace, env: {}, signal: new AbortController().signal, timeoutMs: 10_000, maxTurns: 3,
    log: () => {}, onPid: () => {}, onModelCall: async call => { modelCalls.push(call); } });
  return { adapter, run, runText, pick, spend, store, workspace, modelCalls,
    entries: async () => ((await store.readState<ProviderSpendState>("provider-spend", { limits: {}, entries: [] })).entries ?? []) };
}

describe("Buzha's tool loop on a shared-catalog API model (D-17)", () => {
  it("runs on a free model when both subscriptions are closed, without reserving any money", async () => {
    const f = await fixture();
    const outcome = await f.run();
    expect(outcome, outcome.message).toMatchObject({ ok: true, provider: "openrouter" });
    expect(await readFile(join(f.workspace, "answer.md"), "utf8")).toContain("API-модели общего каталога");
    expect(await f.entries()).toEqual([]);
    // Requirement 6: the call's event names the tier and the rung it ran on.
    expect(f.modelCalls.at(-1)).toMatchObject({ tier: "api", rung: "tool", model: "served/model", ok: true });
  });

  it("refuses to run at all while a subscription is open: the API role never outbids the quota ledger", async () => {
    const f = await fixture({ subscriptionUsable: true });
    expect(await f.run()).toMatchObject({ ok: false, failureClass: "model_unavailable" });
    expect(f.runText).not.toHaveBeenCalled();
  });

  it("on rungs 1-2 a paid-only catalog leaves the role without a model instead of spending", async () => {
    const f = await fixture({ catalog: [catalog[1]], rung: "stronger", weeklyLimitUsd: 10 });
    expect(await f.run()).toMatchObject({ ok: false, failureClass: "model_unavailable" });
    expect(f.runText).not.toHaveBeenCalled();
    expect(await f.entries()).toEqual([]);
  });

  it("on the council rung reserves the paid call before the provider and settles the actual cost after it", async () => {
    const f = await fixture({ catalog: [catalog[1]], rung: "council", weeklyLimitUsd: 10, costUsd: 0.0321 });
    const outcome = await f.run();
    expect(outcome, outcome.message).toMatchObject({ ok: true, provider: "openai" });
    const entries = await f.entries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ provider: "openai", state: "spent", usd: 0.0321, taskId: "t-api-test", agentId: "app:buzha" });
    expect(entries[0].purpose).toContain("council");
    expect(f.modelCalls.at(-1)).toMatchObject({ tier: "api", rung: "council", usd: 0.0321 });
  });

  it("a paid model without a known price is never called, even on the top rung with a limit", async () => {
    const f = await fixture({ catalog: [{ ...catalog[1], estimatedCallUsd: undefined }], rung: "top", weeklyLimitUsd: 10 });
    expect(await f.run()).toMatchObject({ ok: false, failureClass: "model_unavailable" });
    expect(f.runText).not.toHaveBeenCalled();
  });

  it("a hidden model is not selected even when it is the only one in the catalog", async () => {
    const f = await fixture({ catalog: [{ ...catalog[0], exposed: false }], rung: "top" });
    expect(await f.run()).toMatchObject({ ok: false, failureClass: "model_unavailable" });
    expect(f.runText).not.toHaveBeenCalled();
  });

  it("on rungs 3-4 without a weekly limit the paid model is not admitted at all", async () => {
    const f = await fixture({ catalog: [catalog[1]], rung: "council" });
    expect(await f.run()).toMatchObject({ ok: false, failureClass: "model_unavailable" });
    expect(f.runText).not.toHaveBeenCalled();
    expect(await f.entries()).toEqual([]);
  });

  it("a refused reservation makes the task wait for the weekly limit instead of failing it", async () => {
    // The limit fit the estimate at routing time, then another holder of the same week took it first.
    const f = await fixture({ catalog: [catalog[1]], rung: "top", weeklyLimitUsd: 0.06, consumeLimitUsd: 0.05 });
    const outcome = await f.run();
    expect(outcome.ok).toBe(false);
    expect(outcome.waitForResources).toContain("Недельный лимит");
    expect(outcome.failureClass).toBeUndefined();
    expect(f.runText).not.toHaveBeenCalled();
    expect((await f.entries()).filter(entry => entry.taskId === "t-api-test")).toEqual([]);
  });

  it("releases the reservation when the provider call fails, so a failed round costs nothing", async () => {
    const f = await fixture({ catalog: [catalog[1]], rung: "top", weeklyLimitUsd: 10 });
    f.runText.mockResolvedValueOnce({ ok: false, error: "Провайдер вернул 503" });
    expect(await f.run()).toMatchObject({ ok: false, failureClass: "model_unavailable" });
    expect(await f.entries()).toHaveLength(1);
    expect((await f.entries())[0]).toMatchObject({ state: "released", usd: 0.05 });
  });
});
