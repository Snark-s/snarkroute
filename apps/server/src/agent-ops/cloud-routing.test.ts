import { describe, expect, it } from "vitest";
import { ClaudeCodeExecutor, CodexExecutor, LocalRouteExecutor, OpenCodeExecutor, executorPermitted } from "./executors";
import { ApiAgentExecutor } from "./api-executor";
import { rankExecutors, tierOrder } from "./router";
import { QuotaLedger } from "./quota-ledger";

// 19.11.2026: four of seven executors run on subscriptions that hit the owner's reserves; the other three are the local
// 8B model. Cloud executors (docs/designs/api-executors.md) take over while the subscriptions are closed.
describe("cloud executors in routing", () => {
  const auth = async () => ({ installed: true, subscription: true, checkedAt: new Date().toISOString() }) as never;
  const local = new LocalRouteExecutor({ pickModel: async () => undefined, runText: async () => ({ ok: false }) });
  const api = (tier: "free" | "paid") => new ApiAgentExecutor(tier, { models: async () => [], runText: async () => ({ ok: false }), spend: { reserve: async () => ({ granted: false }), settle: async () => undefined } });
  const adapters = [local, new CodexExecutor({ auth }), new ClaudeCodeExecutor({ auth }), new OpenCodeExecutor({ command: () => undefined }), api("free"), api("paid")];
  const probe = { installed: true, authenticated: true, checkedAt: "now", source: "test" };
  const probes = new Map(adapters.map(adapter => [adapter.id, probe]));
  const policy = { allowedExecutors: ["local_route", "codex_cli", "claude_code"] };
  const rank = (spec: Record<string, unknown>, options: { closed?: string[]; preference?: "local" | "subscription"; rung?: "tool" | "council" | "top" } = {}) =>
    rankExecutors({ spec: { goal: "Сделать отчёт", ...spec }, policy, adapters, probes, preference: options.preference ?? "subscription", rung: options.rung,
      availability: (id: string) => ({ usable: !(options.closed ?? []).includes(id) }) } as never);
  const byId = (candidates: ReturnType<typeof rank>) => Object.fromEntries(candidates.map(candidate => [candidate.executorId, candidate]));
  const normal = { requirements: { kind: "analysis", quality: "normal" } };

  it("prefers an open subscription and takes a free cloud executor before the local model when subscriptions are closed", () => {
    expect(rank(normal)[0].executorId).toBe("codex_cli");
    const closed = rank(normal, { closed: ["codex_cli", "claude_code"] });
    expect(closed[0].tier).toBe("free");
    expect(closed.map(c => c.executorId).indexOf("opencode_cli")).toBeLessThan(closed.map(c => c.executorId).indexOf("local_route"));
    expect(tierOrder("subscription")).toEqual(["subscription", "free", "local", "paid"]);
    // In the owner's free schedule the local model still goes first.
    expect(rank(normal, { preference: "local" })[0].executorId).toBe("local_route");
  });

  it("keeps quality high tasks with the subscriptions", () => {
    const high = byId(rank({ requirements: { kind: "code_edit", quality: "high" }, workspace: "C:/w" }, { closed: ["codex_cli", "claude_code"] }));
    expect(high.opencode_cli.suitable).toBe(false);
    expect(high.api_free.suitable).toBe(false);
    expect(high.opencode_cli.reasons.join(" ")).toContain("качество normal ниже требуемого high");
  });

  it("D-21: with the task's consent a strong task goes to the free cloud executor only while the strong ones are closed", () => {
    const strong = { requirements: { kind: "code_edit", quality: "high", qualityFallback: "free_cloud" }, workspace: "C:/w", permissions: { fileWrite: true, shell: "tests" } };
    const closed = rank(strong, { closed: ["codex_cli", "claude_code"] });
    expect(closed[0].executorId).toBe("opencode_cli");
    expect(closed[0].reasons.join(" ")).toContain("D-21");
    // The local model is not in this rung, and a paid API is still kept to D-17.
    expect(byId(closed).local_route.suitable).toBe(false);
    expect(byId(closed).api_paid.suitable).toBe(false);
    // An open subscription takes it back: no fallback while a strong executor is free.
    expect(rank(strong, { closed: ["codex_cli"] })[0].executorId).toBe("claude_code");
    expect(byId(rank(strong, { closed: ["codex_cli"] })).opencode_cli.suitable).toBe(false);
    // Without the consent nothing changes.
    expect(byId(rank({ ...strong, requirements: { kind: "code_edit", quality: "high" } }, { closed: ["codex_cli", "claude_code"] })).opencode_cli.suitable).toBe(false);
  });

  it("D-22: free OpenRouter models are the last resort, after OpenCode and after the local model", () => {
    const ids = (candidates: ReturnType<typeof rank>) => candidates.filter(c => c.suitable && c.available).map(c => c.executorId);
    const closed = ids(rank(normal, { closed: ["codex_cli", "claude_code"] }));
    expect(closed.indexOf("opencode_cli")).toBeLessThan(closed.indexOf("local_route"));
    expect(closed.indexOf("local_route")).toBeLessThan(closed.indexOf("api_free"));
    // Only when nothing else is free does it go first.
    expect(ids(rank(normal, { closed: ["codex_cli", "claude_code", "opencode_cli", "local_route"] }))[0]).toBe("api_free");
  });

  it("respects requirements.web: OpenCode has web tools, the API tool loop does not", () => {
    const web = byId(rank({ requirements: { kind: "analysis", quality: "normal", web: true }, permissions: { network: true, shell: "none" } }, { closed: ["codex_cli", "claude_code"] }));
    expect(web.opencode_cli.suitable).toBe(true);
    expect(web.api_free.suitable).toBe(false);
    expect(web.api_free.reasons.join(" ")).toContain("нет веб-поиска");
  });

  it("lets a paid API executor in only on ladder rungs 3–4 while no subscription can take the task", () => {
    const high = { requirements: { kind: "analysis", quality: "high" } };
    expect(byId(rank(high, { closed: ["codex_cli", "claude_code"] })).api_paid).toMatchObject({ suitable: false, reasons: ["платный API только на ступенях 3–4 лестницы (D-17)"] });
    expect(byId(rank(high, { rung: "top" })).api_paid).toMatchObject({ suitable: false, reasons: ["платный API не нужен: доступна подписка"] });
    const top = rank(high, { rung: "top", closed: ["codex_cli", "claude_code"] });
    expect(top[0].executorId).toBe("api_paid");
  });

  it("is permitted to agents that may use a cloud subscription, not to others", () => {
    const opencode = adapters.find(adapter => adapter.id === "opencode_cli")!;
    expect(executorPermitted({ allowedExecutors: ["claude_code"] }, opencode)).toBe(true);
    expect(executorPermitted({ allowedExecutors: ["local_route"] }, opencode)).toBe(false);
    expect(executorPermitted({ allowedExecutors: ["opencode_cli"] }, opencode)).toBe(true);
    // A stage pinned to the subscriptions by an explicit list does not get cloud executors.
    const pinned = byId(rank({ ...normal, allowedExecutors: ["codex_cli", "claude_code"] }, { closed: ["codex_cli", "claude_code"] }));
    expect(pinned.api_free.suitable).toBe(false);
  });

  it("ledger: cloud executors have no subscription thresholds, but the owner can switch them off and 429 pauses them", () => {
    const ledger = new QuotaLedger();
    ledger.limits.subscriptionUsageCapPercent = { codex: 1, claude: 1 };
    expect(ledger.availability("api_free", "free").usable).toBe(true);
    ledger.recordFailure("api_free", { class: "rate_limited", message: "429 Too Many Requests", source: "test" });
    expect(ledger.availability("api_free", "free")).toMatchObject({ usable: false });
    ledger.limits.cloudExecutorsEnabled = false;
    expect(ledger.availability("opencode_cli", "free")).toMatchObject({ usable: false, reason: "Облачные исполнители (OpenCode, API-модели) выключены владельцем." });
  });
});
