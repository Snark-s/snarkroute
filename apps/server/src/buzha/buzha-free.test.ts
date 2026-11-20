import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BuzhaExecutor, BUZHA_FREE_CONTEXT, BUZHA_PROMPT_OVERHEAD_TOKENS } from "./executor";
import { BuzhaTools, BUZHA_TOOLS } from "./tools";
import { rankExecutors } from "../agent-ops/router";
import type { LocalTextModel } from "../agent-ops/executors";

// 20.11.2026, owner: «у Бужи бесплатного облачного исполнителя так дай». Goal step 14 (agent_tool, quality high) waited
// for Codex (reserve until 22.11) and Claude (until 24.11) while buzha_local's qwen3:8b is too weak for it.
const free = (id: string): LocalTextModel => ({ provider: "openrouter", providerModelId: id, displayName: id, runtimeId: "", contextTokens: BUZHA_FREE_CONTEXT });
const memory = async () => ({ identity: "Бужа", model: "auto", messages: [], jobs: [], tasks: [] });
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

describe("buzha_free routing (D-21 consent)", () => {
  const tools = new BuzhaTools({ bridge: async () => ({ status: "ok" }) });
  const model = async () => free("free/a:free");
  const adapters = (["local", "codex", "claude", "free"] as const).map(tier => new BuzhaExecutor(tier, { tools, model, memory, runText: async () => ({ ok: false }) }));
  const probe = { installed: true, authenticated: true, checkedAt: "now", source: "test" };
  const probes = new Map(adapters.map(adapter => [adapter.id, probe]));
  const spec = (fallback: boolean) => ({ actor: "buzha", goal: "Шаг цели", tools: BUZHA_TOOLS, workspace: "C:/w", requirements: { kind: "agent_tool", quality: "high", ...(fallback ? { qualityFallback: "free_cloud" } : {}) },
    allowedExecutors: ["buzha_local", "buzha_codex", "buzha_claude", "buzha_free", "codex_cli", "claude_code"], executor: "buzha_codex" });
  const rank = (fallback: boolean, closed: string[]) => rankExecutors({ spec: spec(fallback), policy: { allowedExecutors: ["local_route", "codex_cli", "claude_code"] }, adapters, probes, preference: "subscription",
    availability: (id: string) => ({ usable: !closed.includes(id) }) } as never);

  it("puts buzha_free first for a strong step with consent while the subscription roles are closed", () => {
    const ranked = rank(true, ["buzha_codex", "buzha_claude"]);
    expect(ranked[0]).toMatchObject({ executorId: "buzha_free", suitable: true, tier: "free" });
    expect(ranked.find(c => c.executorId === "buzha_local")?.suitable).toBe(false);
  });

  it("keeps the strong step with the subscriptions without consent, and while one of them is open", () => {
    expect(rank(false, ["buzha_codex", "buzha_claude"]).find(c => c.executorId === "buzha_free")?.suitable).toBe(false);
    expect(rank(true, ["buzha_claude"])[0].executorId).toBe("buzha_codex");
    expect(rank(true, ["buzha_claude"]).find(c => c.executorId === "buzha_free")?.suitable).toBe(false);
  });
});

describe("buzha_free tool loop", () => {
  it("keeps Buzha's identity and tools, counts no subscription runs and moves to the next free model on 429", async () => {
    const dir = await mkdtemp(join(tmpdir(), "buzha-free-")); dirs.push(dir);
    const seen: string[] = [], calls: Array<{ tier: string; model: string }> = [];
    const tools = new BuzhaTools({ bridge: async () => ({ status: "ok" }) });
    const executor = new BuzhaExecutor("free", { tools, memory, model: async () => free("free/a:free"), alternatives: async () => [free("free/a:free"), free("free/empty:free"), free("free/b:free")],
      runText: async (picked, prompt) => {
        seen.push(picked.providerModelId);
        expect(prompt).toContain("Ты Бужа");
        if (picked.providerModelId === "free/a:free") return { ok: false, error: "OpenRouter request failed (429). temporarily rate-limited upstream" };
        if (picked.providerModelId === "free/empty:free") return { ok: false, error: 'OpenRouter model "free/empty:free" did not return text. No credits were charged.' };
        return { ok: true, text: JSON.stringify({ actions: [{ tool: "workspace_write", arguments: { path: "answer.md", content: "Проверено" } }], done: true, summary: "готово" }) };
      } });
    expect(executor.profile).toMatchObject({ costTier: "free", quality: "normal", kinds: ["agent_tool"], maxContextTokens: BUZHA_FREE_CONTEXT });
    const task = { id: "t-free", agentId: "app:buzha", workdir: dir, attempts: [{ n: 1 }], spec: { actor: "buzha", goal: "Шаг", tools: BUZHA_TOOLS, workspace: dir, permissions: { fileWrite: true, shell: "tests", network: false }, budget: {} } };
    const outcome = await executor.run({ task, workdir: dir, prompt: "Шаг", brief: "", env: {}, signal: new AbortController().signal, timeoutMs: 60_000, maxTurns: 6, remainingSubscriptionRuns: 0,
      log: () => undefined, onPid: () => undefined, onModelCall: async (call: { tier: string; model: string }) => { calls.push({ tier: call.tier, model: call.model }); } } as never);
    expect(outcome).toMatchObject({ ok: true, model: "free/b:free" });
    expect(seen).toEqual(["free/a:free", "free/empty:free", "free/b:free"]);
    expect(calls.every(call => call.tier === "free")).toBe(true);
    expect(await readFile(join(dir, "answer.md"), "utf8")).toBe("Проверено");
  });
});

describe("buzha_free on a goal step (20.11.2026, step 14: context and model-change loop)", () => {
  const done = JSON.stringify({ actions: [{ tool: "workspace_write", arguments: { path: "answer.md", content: "Проверено" } }], done: true, summary: "готово" });
  const run = async (options: { contextTokens: number; expectedModel?: string; history?: number }) => {
    const dir = await mkdtemp(join(tmpdir(), "buzha-free-ctx-")); dirs.push(dir);
    const prompts: string[] = [];
    const tools = new BuzhaTools({ bridge: async () => ({ status: "ok" }) });
    const small = { ...free("free/small:free"), contextTokens: options.contextTokens };
    const executor = new BuzhaExecutor("free", { tools, memory, model: async () => small, alternatives: async () => [small], runText: async (_picked, prompt) => { prompts.push(prompt); return { ok: true, text: done }; } });
    const bulky = Array.from({ length: options.history ?? 0 }, (_, n) => ({ id: String(n), attempt: 1, at: "now", tool: "browser_snapshot", arguments: {}, ok: true, result: { text: "страница ".repeat(400) } }));
    const task = { id: "t-step", agentId: "app:buzha", workdir: dir, attempts: [{ n: 1, toolCalls: bulky }, { n: 2 }], spec: { actor: "buzha", goal: "Шаг", tools: BUZHA_TOOLS, workspace: dir, permissions: { fileWrite: true, shell: "tests", network: false }, budget: {} } };
    const outcome = await executor.run({ task, workdir: dir, prompt: "Шаг цели", brief: "", env: {}, signal: new AbortController().signal, timeoutMs: 60_000, maxTurns: 4, expectedModel: options.expectedModel,
      log: () => undefined, onPid: () => undefined } as never);
    return { outcome, prompts };
  };

  it("sends the same facts shorter when the full history does not fit the free model's window", async () => {
    const { outcome, prompts } = await run({ contextTokens: 9_000, history: 16 });
    expect(outcome.ok).toBe(true);
    expect(prompts[0].length / 3).toBeLessThanOrEqual(9_000);
    expect(prompts[0]).toContain("сокращены, чтобы поместиться в окно модели");
  });

  it("fails on context only when even the shortest form does not fit", async () => {
    const { outcome } = await run({ contextTokens: 1_000 });
    expect(outcome).toMatchObject({ ok: false, failureClass: "model_unavailable" });
  });

  it("does not refuse when cooling changed the free model after routing", async () => {
    const { outcome } = await run({ contextTokens: BUZHA_FREE_CONTEXT, expectedModel: "free/other:free" });
    expect(outcome.ok).toBe(true);
  });

  it("counts Buzha's own instructions at routing: the overhead covers the shortest real prompt", async () => {
    const { prompts } = await run({ contextTokens: BUZHA_FREE_CONTEXT });
    expect(prompts[0].length / 3).toBeLessThan(BUZHA_PROMPT_OVERHEAD_TOKENS);
    const tools = new BuzhaTools({ bridge: async () => ({ status: "ok" }) });
    const adapter = new BuzhaExecutor("free", { tools, memory, model: async () => free("free/a:free"), runText: async () => ({ ok: false }) });
    const ranked = rankExecutors({ spec: { actor: "buzha", goal: "x".repeat((BUZHA_FREE_CONTEXT - BUZHA_PROMPT_OVERHEAD_TOKENS + 100) * 3), requirements: { kind: "agent_tool", quality: "normal" } },
      policy: { allowedExecutors: ["codex_cli"] }, adapters: [adapter], probes: new Map([[adapter.id, { installed: true, authenticated: true, checkedAt: "now", source: "test" }]]) } as never);
    expect(ranked[0]).toMatchObject({ suitable: false });
    expect(ranked[0].reasons.join(" ")).toContain("контекст");
  });
});
