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
  const normal = { requirements: { kind: "analysis", quality: "normal" }, workspace: "C:/w" };

  it("D-23: the simplest executor first at any hour — local, free cloud, then the subscriptions", () => {
    // 24.11.2026, owner: «Легкие задачи должны делатся простыми моделями. Умные — только если без них совсем никак».
    const ids = rank(normal, { preference: "local" }).filter(c => c.suitable).map(c => c.executorId);
    expect(ids[0]).toBe("local_route");
    expect(ids.indexOf("opencode_cli")).toBeLessThan(ids.indexOf("codex_cli"));
    expect(tierOrder("local")).toEqual(["local", "free", "subscription", "paid"]);
    // While the local executor waits for GPU/RAM, the free cloud goes first and local last.
    expect(tierOrder("subscription")).toEqual(["free", "subscription", "local", "paid"]);
    expect(rank(normal, { preference: "subscription" })[0].tier).toBe("free");
  });

  it("uses what was accepted before only between neighbours of one tier, and never above the owner's order or choice", () => {
    const order = (measured: Record<string, [number, number]>, spec: Record<string, unknown> = {}) => {
      const list = rankExecutors({ spec: { goal: "x", ...normal, ...spec }, policy, adapters, probes, preference: "local", availability: () => ({ usable: true }),
        measured: (id: string) => measured[id] ? { accepted: measured[id][0], judged: measured[id][1] } : undefined } as never).filter(c => c.suitable);
      return { ids: list.map(c => c.executorId), why: (id: string) => list.find(c => c.executorId === id)!.reasons.join(" ") };
    };
    const declared = order({}).ids;
    const [first, second] = declared.filter(id => ["codex_cli", "claude_code"].includes(id));
    // Mostly refused against mostly accepted: the neighbours change places, and the reason is written in words.
    const learned = order({ [first]: [1, 12], [second]: [9, 12], local_route: [0, 40] });
    expect(learned.ids.filter(id => [first, second].includes(id))).toEqual([second, first]);
    expect(learned.why(first)).toContain("принято 1 из 12");
    // The local model stays first however weak it is: the order of tiers is the owner's (D-23).
    expect(learned.ids[0]).toBe("local_route");
    // Too few results, or no clear difference: the declared order.
    expect(order({ [first]: [0, 7], [second]: [7, 7] }).ids).toEqual(declared);
    expect(order({ [first]: [4, 12], [second]: [9, 12] }).ids).toEqual(declared);
    // The executor the owner chose is never moved by statistics.
    expect(order({ [first]: [0, 30], [second]: [30, 30] }, { executor: first }).ids[0]).toBe(first);
  });

  // 22.11.2026: a text task without a working folder was offered to api_free/opencode_cli, which refuse at once
  // ("работает только в рабочей папке задачи (workspace)"). The router must leave it to the local model instead.
  it("never offers a workspace-only cloud executor to a task without a workspace", () => {
    const text = { requirements: { kind: "text", quality: "normal" } };
    const candidates = byId(rank(text, { closed: ["codex_cli", "claude_code"] }));
    expect(candidates.opencode_cli.suitable).toBe(false);
    expect(candidates.api_free.suitable).toBe(false);
    expect(candidates.opencode_cli.reasons.join(" ")).toContain("рабочей папке");
    expect(candidates.api_free.reasons.join(" ")).toContain("рабочей папке");
    // The task still has somewhere to go: the local model answers text without files.
    expect(rank(text, { closed: ["codex_cli", "claude_code"] })[0].executorId).toBe("local_route");
    // With a workspace the same task is offered to the free cloud executor again.
    expect(byId(rank({ ...text, workspace: "C:/w" }, { closed: ["codex_cli", "claude_code"] })).api_free.suitable).toBe(true);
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
    const closed = ids(rank(normal, { closed: ["codex_cli", "claude_code"], preference: "local" }));
    // D-23 puts local first; D-22 keeps free OpenRouter after everything else.
    expect(closed.indexOf("local_route")).toBeLessThan(closed.indexOf("opencode_cli"));
    expect(closed.indexOf("opencode_cli")).toBeLessThan(closed.indexOf("api_free"));
    // Only when nothing else is free does it go first.
    expect(ids(rank(normal, { closed: ["codex_cli", "claude_code", "opencode_cli", "qoder_cli", "local_route"], preference: "local" }))[0]).toBe("api_free");
  });

  it("D-23: after a refused attempt by a weaker executor the next one is strong, unless no strong one is allowed", () => {
    const strong = byId(rankExecutors({ spec: { goal: "x", ...normal }, policy, adapters, probes, preference: "local", escalate: true } as never));
    expect(strong.local_route.suitable).toBe(false);
    expect(strong.codex_cli.suitable).toBe(true);
    const onlyWeak = byId(rankExecutors({ spec: { goal: "x", ...normal, allowedExecutors: ["local_route"] }, policy, adapters, probes, preference: "local", escalate: true } as never));
    expect(onlyWeak.local_route.suitable).toBe(true);
  });

  it("D-25: after the local model's refused attempt, while every strong executor is closed, a free cloud one that has not tried yet takes it", () => {
    // 27.11.2026: five of Buzha's inbox tasks waited days for buzha_codex/buzha_claude after qwen3:8b's answer was
    // returned for more work, while buzha_free stood idle.
    const closed = (id: string) => ({ usable: !["codex_cli", "claude_code"].includes(id) });
    const after = (tried: string[]) => byId(rankExecutors({ spec: { goal: "x", ...normal }, policy, adapters, probes, preference: "local", escalate: true, refusedWeak: tried, availability: closed } as never));
    const step = after(["local_route"]);
    expect(step.local_route.suitable).toBe(false);
    expect(step.opencode_cli.suitable).toBe(true);
    expect(step.opencode_cli.reasons.join(" ")).toContain("D-25");
    expect(step.api_paid.suitable).toBe(false);
    // The one that already tried does not get it again; when every free one has tried, the task waits for a strong one.
    expect(after(["local_route", "opencode_cli"]).opencode_cli.suitable).toBe(false);
    expect(after(["local_route", "opencode_cli"]).api_free.suitable).toBe(true);
    expect(after(["local_route", "opencode_cli", "api_free"]).api_free.suitable).toBe(false);
    // An open strong executor keeps D-23: no step down while it can take the task.
    const open = byId(rankExecutors({ spec: { goal: "x", ...normal }, policy, adapters, probes, preference: "local", escalate: true, refusedWeak: ["local_route"], availability: () => ({ usable: true }) } as never));
    expect(open.opencode_cli.suitable).toBe(false);
    expect(open.codex_cli.suitable).toBe(true);
    // A task that asked for high itself is not lowered (that is D-21's consent).
    const asked = byId(rankExecutors({ spec: { goal: "x", requirements: { kind: "analysis", quality: "high" } }, policy, adapters, probes, preference: "local", escalate: true, refusedWeak: ["local_route"], availability: closed } as never));
    expect(asked.opencode_cli.suitable).toBe(false);
  });

  it("respects requirements.web: OpenCode has web tools, the API tool loop does not", () => {
    const web = byId(rank({ requirements: { kind: "analysis", quality: "normal", web: true }, workspace: "C:/w", permissions: { network: true, shell: "none" } }, { closed: ["codex_cli", "claude_code"] }));
    expect(web.opencode_cli.suitable).toBe(true);
    expect(web.api_free.suitable).toBe(false);
    expect(web.api_free.reasons.join(" ")).toContain("нет веб-поиска");
  });

  it("lets a paid API executor in only on ladder rungs 3–4 while no subscription can take the task", () => {
    const high = { requirements: { kind: "analysis", quality: "high" }, workspace: "C:/w" };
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
