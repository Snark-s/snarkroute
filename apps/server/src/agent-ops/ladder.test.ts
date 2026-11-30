import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, beforeAll, afterAll } from "vitest";
import { AgentRegistry } from "./agents";
import { AgentTaskService } from "./tasks";
import { AgentOpsStore } from "./store";
import { LockManager } from "./locks";
import { QuotaLedger } from "./quota-ledger";
import { ResourceDispatcher } from "./resources";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import type { ExecutorAdapter } from "./executors";
import type { AgentTask, TaskSpec } from "./types";
import { CouncilService, DEFAULT_MAX_STRATEGIES, chooseAdvisors, councilPrompt, estimateTextCostUsd, ladderRung, type AdvisorModel, type CouncilAdvice } from "./ladder";
import { ProviderSpendService } from "./provider-spend";
import { toolHintText } from "./index";
// 30.11.2026: these tests pin the legacy behaviour (approach ladder, several Acceptor returns, agents
// delegating to themselves), still in the code behind SNARK_SIMPLE=0. The default simple policy: simple-policy.test.ts.
beforeAll(() => { process.env.SNARK_SIMPLE = "0"; });
afterAll(() => { delete process.env.SNARK_SIMPLE; });

const dirs: string[] = [], services: AgentTaskService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) { service.close(); await service.drain(); }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const model = (displayName: string, tier: AdvisorModel["tier"], family: string, provider = tier === "subscription" ? `${family}_subscription` : "openrouter", estimateUsd?: number): AdvisorModel =>
  ({ provider, providerModelId: displayName.toLowerCase(), displayName, tier, family, ...(estimateUsd !== undefined ? { estimateUsd } : {}) });
const task = (over: Partial<AgentTask> = {}) => ({ id: "t-1", agentId: "app:test", title: "Задача", spec: { goal: "Собрать отчёт", acceptance: ["Файл report.md существует"] }, attempts: [
  { n: 1, executor: "local_route", startedAt: "", outcome: "failed", error: "не тот формат" }, { n: 2, executor: "codex_cli", startedAt: "", outcome: "failed", failureClass: "timeout" }], reviews: [], ...over }) as unknown as AgentTask;

describe("D-17 ladder: rungs", () => {
  it("opens tool → stronger → council → top and stays on top", () => {
    expect([0, 1, 2, 3, 7, undefined].map(ladderRung)).toEqual(["tool", "stronger", "council", "top", "top", "tool"]);
    expect(DEFAULT_MAX_STRATEGIES).toBe(4);
  });
});

describe("D-17 ladder: who advises", () => {
  it("takes different families and no paid model while a subscription is usable", () => {
    const { chosen, skipped } = chooseAdvisors([model("Opus", "subscription", "anthropic"), model("Sonnet", "subscription", "anthropic"), model("GPT", "subscription", "openai"),
      model("Free Llama", "free", "llama"), model("Paid Gemini", "paid", "google", "openrouter", 0.02)], { size: 3, subscriptionUsable: () => true });
    expect(chosen.map(item => item.displayName)).toEqual(["Opus", "GPT", "Free Llama"]);
    expect(skipped).toEqual([]);
  });
  it("skips an exhausted subscription and allows paid only when no subscription is usable", () => {
    const candidates = [model("Opus", "subscription", "anthropic"), model("GPT", "subscription", "openai"), model("Paid Gemini", "paid", "google", "openrouter", 0.02)];
    const partly = chooseAdvisors(candidates, { size: 3, subscriptionUsable: provider => provider === "openai_subscription" });
    expect(partly.chosen.map(item => item.displayName)).toEqual(["GPT"]);
    expect(partly.skipped.map(item => item.reason)).toEqual(["подписка сейчас недоступна по журналу квот", "платный API не нужен: доступна подписка"]);
    const none = chooseAdvisors(candidates, { size: 3, subscriptionUsable: () => false });
    expect(none.chosen.map(item => item.displayName)).toEqual(["Paid Gemini"]);
  });
  it("shows an adviser the goal, the acceptance terms and why earlier attempts failed", () => {
    const prompt = councilPrompt(task(), "исчерпаны попытки способа approach-2", "council");
    expect(prompt).toContain("Собрать отчёт"); expect(prompt).toContain("Файл report.md существует");
    expect(prompt).toContain("попытка 1, local_route"); expect(prompt).toContain("не тот формат"); expect(prompt).toContain("approach-2");
  });
});

describe("D-17 ladder: paid advisers stay inside the provider's weekly limit", () => {
  async function fixture(limitUsd: number | undefined, subscriptions = false) {
    const dir = await mkdtemp(join(tmpdir(), "ladder-")); dirs.push(dir);
    const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 5) });
    const spend = new ProviderSpendService({ store: new AgentOpsStore(dir), now: () => Date.parse("2026-11-11T09:00:00Z") });
    if (limitUsd !== undefined) await spend.setLimit(registry.owner("test"), "openrouter", { amount: limitUsd, currency: "USD" });
    const calls: Array<{ model: string; allowPaid: boolean }> = [];
    const council = new CouncilService({ spend, subscriptionUsable: () => subscriptions,
      candidates: async () => [model("Opus", "subscription", "anthropic"), model("Paid Gemini", "paid", "google", "openrouter", 0.02), model("Paid Mistral", "paid", "mistral", "openrouter", 0.02)],
      runText: async (advisor, _prompt, options) => { calls.push({ model: advisor.displayName, allowPaid: options.allowPaid }); return { ok: true, text: `совет ${advisor.displayName}`, costUsd: 0.015 }; } });
    return { spend, council, calls };
  }
  it("without a limit no paid call is made", async () => {
    const f = await fixture(undefined);
    const advice = await f.council.advise(task(), "почему", "council");
    expect(f.calls).toEqual([]); expect(advice.text).toBe("");
    expect(advice.members.filter(member => member.tier === "paid").every(member => /не задан недельный лимит/.test(member.reason ?? ""))).toBe(true);
  });
  it("reserves before the call, records the actual cost and stops at the limit", async () => {
    const f = await fixture(0.03);
    const advice = await f.council.advise(task(), "почему", "council");
    // 0.02 + 0.02 does not fit into 0.03: exactly one paid adviser runs.
    expect(f.calls).toEqual([{ model: expect.stringMatching(/^Paid/), allowPaid: true }]);
    expect(advice.text).toContain("Консилиум (1 из 2");
    const week = (await f.spend.status(["openrouter"])).providers[0];
    expect(week.spentUsd).toBe(0.015); expect(week.reservedUsd).toBe(0); expect(week.remainingUsd).toBe(0.015);
  });
  it("with a usable subscription the council does not touch paid models", async () => {
    const f = await fixture(10, true);
    await f.council.advise(task(), "почему", "council");
    expect(f.calls).toEqual([{ model: "Opus", allowPaid: false }]);
    expect((await f.spend.status(["openrouter"])).providers[0].spentUsd).toBe(0);
  });
  it("the top rung asks one model", async () => {
    const f = await fixture(10, true);
    const advice = await f.council.advise(task(), "почему", "top");
    expect(f.calls).toHaveLength(1); expect(advice.text).toContain("Разбор самой сильной доступной модели");
  });
});

describe("D-17 ladder: prices and tools", () => {
  it("estimates only from a fresh per-token price list", () => {
    expect(estimateTextCostUsd({ status: "fresh", currency: "USD", unit: "token", pricing: { prompt: "0.000003", completion: "0.000015" } }, 1000, 1000)).toBe(0.018);
    expect(estimateTextCostUsd({ status: "fresh", currency: "RUB", unit: "token", pricing: { prompt: 0.0003, completion: 0.0015 } }, 1000, 1000, 100)).toBe(0.018);
    expect(estimateTextCostUsd({ status: "stale", currency: "USD", unit: "token", pricing: { prompt: 1, completion: 1 } }, 1, 1)).toBeUndefined();
    expect(estimateTextCostUsd({ status: "fresh", currency: "USD", unit: "request", pricing: { request: 1 } }, 1, 1)).toBeUndefined();
    expect(estimateTextCostUsd({ status: "fresh", currency: "USD", unit: "token", pricing: { prompt: 0, completion: 0 } }, 1, 1)).toBeUndefined();
    expect(estimateTextCostUsd(undefined, 1, 1)).toBeUndefined();
  });
  it("names Workshop tools that match the task and never executors or models", () => {
    const entries = [{ id: "tools:tesseract", kind: "tool_group", title: "Tesseract", summary: "Рендер трёхмерной сцены в картинку PNG" },
      { id: "executor:codex", kind: "executor", title: "Codex", summary: "Рендер сцены картинку" }, { id: "tools:ae", kind: "tool_group", title: "After Effects", summary: "Монтаж" }];
    const text = toolHintText(entries, "Нужен рендер сцены в картинку");
    expect(text).toContain("tools:tesseract"); expect(text).not.toContain("executor:codex"); expect(text).not.toContain("tools:ae");
    expect(toolHintText(entries, "Написать письмо")).toBeUndefined();
  });
});

describe("D-17 ladder: a task that is never accepted climbs every rung", () => {
  it("asks the council on rung 3, runs the top model on rung 4 and then fails with a diagnosis", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ladder-task-")); dirs.push(dir);
    const workspace = join(dir, "project"); await mkdir(workspace, { recursive: true });
    const store = new AgentOpsStore(join(dir, "data")), registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 1) });
    const runs: Array<{ strategy?: string; modelTier?: string; advised: boolean }> = [];
    const adapter: ExecutorAdapter = {
      id: "codex_cli", label: "Controlled executor", profile: { kinds: ["code_edit", "analysis"], editsFiles: true, shell: true, maxContextTokens: 200000, quality: "high", pause: "none", costTier: "subscription", order: 0 },
      probe: async () => ({ installed: true, authenticated: true, source: "fixture", checkedAt: new Date().toISOString() }),
      resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
      run: async context => { runs.push({ strategy: context.task.strategy, modelTier: context.modelTier, advised: context.prompt.includes("совет консилиума") }); return { ok: true, message: "готово", summary: "Сделано." }; }
    };
    const mode = async () => effectiveComputerMode(defaultComputerModeState());
    const dispatcher = new ResourceDispatcher({ mode, telemetry: async () => ({ memory: { totalMiB: 64000, usedMiB: 8000, freeMiB: 56000 }, cpuCount: 16, capturedAt: new Date().toISOString() }), ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }) });
    const ledger = new QuotaLedger();
    ledger.recordQuotaReport("codex_cli", { source: "controlled ladder fixture", windows: [{ id: "five_hour", label: "fixture session", usedPercent: 0 }, { id: "week", label: "fixture week", usedPercent: 0 }] });
    const asked: string[] = [];
    const council = { advise: async (_task: AgentTask, _why: string, kind: "council" | "top"): Promise<CouncilAdvice> => { asked.push(kind);
      return { mode: kind, at: new Date().toISOString(), members: [{ model: "Opus", provider: "claude_subscription", tier: "subscription", family: "anthropic", ok: true }], text: `совет консилиума (${kind})` }; } };
    const service = new AgentTaskService({ store, registry, ledger, locks: new LockManager(), dispatcher, adapters: [adapter], mode, apiUrl: "http://127.0.0.1:1", worktreeRoot: join(dir, "worktrees"), tickMs: 60000,
      council, workspace: { alive: async () => false } });
    await service.init(); services.push(service);
    const spec: TaskSpec = { goal: "Publish the profile in the controlled environment", workspace,
      criteria: [{ id: "published", description: "Profile is published", required: true, checkIndexes: [0], review: "machine" }],
      checks: [{ type: "file_contains", path: "profile.json", text: '"published":true' }],
      retry: { maxAttempts: 1, sameFailureLimit: 5, delayMs: 10, maxDelayMs: 10 }, budget: { wallMinutes: 5, subscriptionRuns: 20 } };
    const { task: submitted } = await service.submit(registry.mcpClient("test"), spec);
    const start = Date.now(); let done = service.get(submitted.id)!;
    for (;;) { service.kick(); await service.settle(); done = service.get(submitted.id)!; if (["failed", "blocked"].includes(done.state)) break; if (Date.now() - start > 20000) throw new Error(`stuck: ${done.state}: ${done.reason}`); await new Promise(resolve => setTimeout(resolve, 15)); }

    expect(done.state).toBe("failed"); expect(done.ownerReason).toBeUndefined();
    expect(done.strategyRotations).toBe(3);
    expect(done.reason).toMatch(/Исчерпаны все способы \(4\)/);
    expect(asked).toEqual(["council", "top"]);
    expect(done.ladder?.rung).toBe("top"); expect(done.modelTier).toBe("top");
    // Rungs 1–2 run the everyday model without advice; rung 3 gets the council's advice; rung 4 also runs the top model.
    expect(runs.map(run => run.modelTier ?? "everyday")).toEqual(["everyday", "everyday", "everyday", "top"]);
    expect(runs.map(run => run.advised)).toEqual([false, false, true, true]);
  }, 30000);
});
