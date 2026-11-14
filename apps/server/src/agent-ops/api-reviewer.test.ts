import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ApiReviewerExecutor, reviewCostUsd, type ApiReviewerModel } from "./api-reviewer";
import { GoldfishReviewService } from "./goldfish";
import { AgentOpsStore } from "./store";
import { AgentRegistry } from "./agents";
import { QuotaLedger } from "./quota-ledger";
import { ResourceDispatcher } from "./resources";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import type { AgentTask } from "./types";
import type { ExecutorAdapter } from "./executors";

// D-18, 13.11.2026: with every subscription closed the ladder design waited for reviewers while the weekly API limits
// (Polza 100 ₽, OpenRouter $3, KIE $2) had never been touched.
const PRICE = { status: "fresh", currency: "USD", unit: "token", pricing: { prompt: "0.000001", completion: "0.000002" } };
const free: ApiReviewerModel = { provider: "openrouter", providerModelId: "free/model:free", displayName: "Free", family: "gemini", tier: "free", contextTokens: 128000 };
const paid: ApiReviewerModel = { provider: "polza", providerModelId: "openai/gpt-4o", displayName: "GPT-4o", family: "openai", tier: "paid", contextTokens: 128000, pricing: PRICE };
const context = (prompt = "review this") => ({ task: { id: "t-1", agentId: "mcp:x" } as AgentTask, prompt, brief: "brief", workdir: "w", env: {}, signal: new AbortController().signal, timeoutMs: 1000, maxTurns: 1, log: () => {}, onPid: () => {} });
const spend = (granted = true) => ({ reserve: vi.fn(async () => granted ? { granted: true, id: "r1" } : { granted: false, reason: "Для polza не задан недельный лимит" }), settle: vi.fn(async () => {}) });

describe("API reviewer (D-18)", () => {
  it("a free model answers without touching money", async () => {
    const money = spend(), runText = vi.fn(async () => ({ ok: true, text: '{"findings":[]}' }));
    const result = await new ApiReviewerExecutor(free, { runText, spend: money }).run(context());
    expect(result).toMatchObject({ ok: true, summary: '{"findings":[]}' });
    expect(money.reserve).not.toHaveBeenCalled();
    expect((runText.mock.calls[0] as any)[3]).toMatchObject({ allowPaid: false });
  });

  it("a paid model reserves before the call and settles the actual cost after it", async () => {
    const money = spend(), runText = vi.fn(async () => ({ ok: true, text: "{}", costUsd: 0.012 }));
    await new ApiReviewerExecutor(paid, { runText, spend: money }).run(context("x".repeat(3000)));
    expect(money.reserve).toHaveBeenCalledWith("polza", reviewCostUsd(paid, "x".repeat(3000)), expect.objectContaining({ taskId: "t-1" }));
    expect(money.settle).toHaveBeenCalledWith("r1", "spent", 0.012);
    expect((runText.mock.calls[0] as any)[3]).toMatchObject({ allowPaid: true });
  });

  it("a refused reservation is a wait for money, and the model is not called", async () => {
    const money = spend(false), runText = vi.fn();
    const result = await new ApiReviewerExecutor(paid, { runText, spend: money }).run(context());
    expect(result).toMatchObject({ ok: false, failureClass: "model_unavailable" });
    expect(runText).not.toHaveBeenCalled();
  });

  it("a failed paid call releases its reservation", async () => {
    const money = spend();
    await new ApiReviewerExecutor(paid, { runText: async () => ({ ok: false, error: "500" }), spend: money }).run(context());
    expect(money.settle).toHaveBeenCalledWith("r1", "released", undefined);
  });
});

describe("Goldfish picks API reviewers only while every subscription is closed", () => {
  const dirs: string[] = [];
  afterAll(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }); });
  async function service(subscriptionOpen: boolean, remaining: Record<string, number>) {
    const dir = await mkdtemp(join(tmpdir(), "api-reviewer-")); dirs.push(dir);
    const ledger = new QuotaLedger();
    ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "s", usedPercent: subscriptionOpen ? 0 : 100 }, { id: "week", label: "w", usedPercent: 0 }] });
    const codex: ExecutorAdapter = { id: "codex_cli", label: "Codex", profile: { kinds: ["analysis"], editsFiles: false, shell: false, maxContextTokens: 200000, quality: "high", pause: "none", costTier: "subscription", order: 0 },
      probe: async () => ({ installed: true, authenticated: true, source: "fixture", checkedAt: new Date().toISOString(), model: "gpt-test" }), resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }), run: async () => ({ ok: true, message: "" }) };
    const mode = async () => effectiveComputerMode(defaultComputerModeState());
    const dispatcher = new ResourceDispatcher({ mode, telemetry: async () => ({ memory: { totalMiB: 64000, usedMiB: 8000, freeMiB: 56000 }, cpuCount: 16, capturedAt: new Date().toISOString() }), ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }) });
    const goldfish = new GoldfishReviewService({ registry: new AgentRegistry([dir], { secret: Buffer.alloc(32, 2) }), ledger, dispatcher, store: new AgentOpsStore(join(dir, "data")), isolationRoot: join(dir, "gf"),
      reviewers: [codex], apiModels: async () => [free, paid, { ...paid, provider: "kie", providerModelId: "no-price", displayName: "No price", family: "x", pricing: undefined }],
      apiReviewer: model => new ApiReviewerExecutor(model, { runText: async () => ({ ok: true, text: "{}" }), spend: spend() }), apiRemainingUsd: async provider => remaining[provider] ?? 0 });
    const state = { rounds: [], settled: [], rejected: [], excluded: {} as Record<string, string> };
    const task = { id: "t", agentId: "mcp:x", spec: { goal: "g" } } as unknown as AgentTask;
    const candidates = await (goldfish as any).candidates(task, state, { target: { text: "doc" }, context: [] }, {});
    return { keys: candidates.map((c: any) => c.key), excluded: state.excluded, goldfish };
  }

  it("D-20: acceptance gets the same API reviewers, without the executor's family and unpaid paid ones", async () => {
    const { goldfish } = await service(false, { polza: 1.2 });
    const all = (await goldfish.apiReviewers()).map(a => a.id);
    expect(all).toEqual([`api:${free.provider}:${free.providerModelId}`, `api:${paid.provider}:${paid.providerModelId}`]);
    expect((await goldfish.apiReviewers(free.family)).map(a => a.id)).toEqual([`api:${paid.provider}:${paid.providerModelId}`]);
    const { goldfish: noLimit } = await service(false, {});
    expect((await noLimit.apiReviewers()).map(a => a.id)).toEqual([`api:${free.provider}:${free.providerModelId}`]);
  });
  it("subscriptions closed: free and limited paid models review, a paid one without a price or limit does not", async () => {
    const { keys, excluded } = await service(false, { polza: 1.2 });
    expect(keys).toEqual(["api:openrouter:free/model:free", "api:polza:openai/gpt-4o"]);
    expect(excluded["api:kie:no-price"]).toMatch(/цена неизвестна/);
    expect((await service(false, {})).excluded["api:polza:openai/gpt-4o"]).toMatch(/недельный лимит polza не задан или исчерпан/);
  });

  it("an open subscription is used and no API model is offered", async () => {
    expect((await service(true, { polza: 1.2 })).keys).toEqual(["codex_cli"]);
  });
});
