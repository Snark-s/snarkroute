import { describe, expect, it } from "vitest";
import { executorPerformanceReport, modelPerformanceLines, modelPerformanceReport, shadowRoutingRecommendation, summarizeExecutorPerformance } from "./executor-performance";
import type { AgentTask, Attempt, TaskState } from "./types";
import type { RouteCandidate } from "./router";

let seq = 0;
function task(state: TaskState, attempts: Attempt[], kind: "text" | "code_edit" = "text"): AgentTask {
  seq += 1;
  return {
    id: `t-${seq}`,
    spec: { goal: "test goal", requirements: { kind } },
    title: "test",
    state,
    reason: "",
    agentId: "test-agent",
    chain: { rootTaskId: `t-${seq}`, depth: 0, agents: ["test-agent"], fingerprints: [] },
    fingerprint: `fp-${seq}`,
    priority: 0,
    createdAt: "2026-11-17T00:00:00.000Z",
    updatedAt: "2026-11-17T00:00:00.000Z",
    excludedExecutors: {},
    attempts,
    lockKeys: []
  };
}
function attempt(executor: string, overrides: Partial<Attempt> = {}): Attempt {
  return { n: 1, executor, startedAt: "2026-11-17T00:00:00.000Z", ...overrides };
}

describe("summarizeExecutorPerformance", () => {
  it("ignores tasks with no independent verdict yet", () => {
    const tasks = [task("running", [attempt("nemotron")]), task("queued", [attempt("nemotron")])];
    expect(summarizeExecutorPerformance(tasks)).toEqual([]);
  });

  it("credits the last attempt's executor with a verified task", () => {
    const tasks = [task("verified", [attempt("nemotron", { endedAt: "2026-11-17T00:10:00.000Z", model: "nemotron-70b" })])];
    const [stats] = summarizeExecutorPerformance(tasks);
    expect(stats).toMatchObject({ executorId: "nemotron", kind: "text", attempts: 1, verifiedAttempts: 1, failedAttempts: 0 });
    expect(stats.models).toEqual({ "nemotron-70b": 1 });
    expect(stats.measuredDurations).toBe(1);
    expect(stats.totalDurationMs).toBe(10 * 60_000);
  });

  it("credits a failed task's last attempt as failed, and an earlier ladder rotation attempt as failed too", () => {
    // Ladder escalation: a cheap executor fails this attempt, a stronger one is tried next.
    const first = attempt("nemotron", { n: 1, outcome: "failed", failureClass: "verification", endedAt: "2026-11-17T00:05:00.000Z" });
    const second = attempt("claude_cli", { n: 2, startedAt: "2026-11-17T00:05:00.000Z", outcome: "failed", endedAt: "2026-11-17T00:20:00.000Z" });
    const stats = summarizeExecutorPerformance([task("failed", [first, second])]);
    const nemotron = stats.find(s => s.executorId === "nemotron")!;
    const claude = stats.find(s => s.executorId === "claude_cli")!;
    expect(nemotron.failedAttempts).toBe(1);
    expect(nemotron.failureClasses).toEqual({ verification: 1 });
    expect(claude.failedAttempts).toBe(1);
  });

  it("does not blame an earlier attempt that was superseded by a later, decisive one", () => {
    // First attempt made some progress (outcome unknown, e.g. budget rotation) but was not itself the
    // one verified; only the deciding last attempt should get the verified credit.
    const first = attempt("nemotron", { n: 1, outcome: "unknown", endedAt: "2026-11-17T00:05:00.000Z" });
    const second = attempt("claude_cli", { n: 2, startedAt: "2026-11-17T00:05:00.000Z", endedAt: "2026-11-17T00:20:00.000Z" });
    const stats = summarizeExecutorPerformance([task("verified", [first, second])]);
    const nemotron = stats.find(s => s.executorId === "nemotron")!;
    const claude = stats.find(s => s.executorId === "claude_cli")!;
    expect(nemotron.verifiedAttempts).toBe(0);
    expect(nemotron.unknownAttempts).toBe(1);
    expect(claude.verifiedAttempts).toBe(1);
  });

  it("excludes pre-import history entries recorded under the external executor", () => {
    const stats = summarizeExecutorPerformance([task("verified", [attempt("external", { outcome: "unknown" })])]);
    expect(stats).toEqual([]);
  });

  it("keeps task kinds apart", () => {
    const tasks = [
      task("verified", [attempt("nemotron")], "text"),
      task("verified", [attempt("nemotron")], "code_edit")
    ];
    const stats = summarizeExecutorPerformance(tasks);
    expect(stats).toHaveLength(2);
    expect(stats.map(s => s.kind).sort()).toEqual(["code_edit", "text"]);
  });
});

describe("executorPerformanceReport", () => {
  it("computes rates and flags a sample too small to trust", () => {
    const tasks = [
      task("verified", [attempt("nemotron", { endedAt: "2026-11-17T00:05:00.000Z" })]),
      task("verified", [attempt("nemotron", { endedAt: "2026-11-17T00:05:00.000Z" })]),
      task("failed", [attempt("nemotron", { outcome: "failed" })])
    ];
    const [row] = executorPerformanceReport(tasks);
    expect(row).toMatchObject({ executorId: "nemotron", kind: "text", attempts: 3, sampleTooSmall: false });
    expect(row.verifiedRate).toBeCloseTo(2 / 3);
    expect(row.failedRate).toBeCloseTo(1 / 3);
  });

  it("flags rows below the minimum sample size", () => {
    const [row] = executorPerformanceReport([task("verified", [attempt("nemotron")])], 3);
    expect(row.sampleTooSmall).toBe(true);
  });
});

describe("modelPerformanceReport", () => {
  it("keeps two models behind the same executor apart (point 6: Nemotron vs Astra Pro, not local_route averaged)", () => {
    const tasks = [
      task("verified", [attempt("local_route", { model: "nemotron-70b", endedAt: "2026-11-17T00:05:00.000Z" })]),
      task("verified", [attempt("local_route", { model: "nemotron-70b", endedAt: "2026-11-17T00:05:00.000Z" })]),
      task("verified", [attempt("local_route", { model: "nemotron-70b", endedAt: "2026-11-17T00:05:00.000Z" })]),
      task("failed", [attempt("local_route", { model: "astra-pro", outcome: "failed" })]),
      task("failed", [attempt("local_route", { model: "astra-pro", outcome: "failed" })]),
      task("failed", [attempt("local_route", { model: "astra-pro", outcome: "failed" })])
    ];
    const rows = modelPerformanceReport(tasks);
    const nemotron = rows.find(row => row.modelId === "nemotron-70b")!;
    const astra = rows.find(row => row.modelId === "astra-pro")!;
    expect(nemotron).toMatchObject({ kind: "text", attempts: 3, executorIds: ["local_route"], sampleTooSmall: false });
    expect(nemotron.verifiedRate).toBeCloseTo(1);
    expect(astra).toMatchObject({ kind: "text", attempts: 3, executorIds: ["local_route"] });
    expect(astra.failedRate).toBeCloseTo(1);
  });

  it("falls back to the executor id when an attempt did not record a model", () => {
    const [row] = modelPerformanceReport([task("verified", [attempt("claude_code", { endedAt: "2026-11-17T00:05:00.000Z" })])]);
    expect(row).toMatchObject({ modelId: "claude_code", executorIds: ["claude_code"] });
  });

  it("lists every executor that ran a model under the same task kind", () => {
    const tasks = [
      task("verified", [attempt("claude_code", { model: "opus", endedAt: "2026-11-17T00:05:00.000Z" })]),
      task("verified", [attempt("codex_cli", { model: "opus", endedAt: "2026-11-17T00:05:00.000Z" })])
    ];
    const [row] = modelPerformanceReport(tasks);
    expect(row.modelId).toBe("opus");
    expect(row.executorIds).toEqual(["claude_code", "codex_cli"]);
    expect(row.attempts).toBe(2);
  });

  it("point 1 of the goal (\"токены и фактические расходы\"): sums cost/tokens from attempt.modelCalls, the same provenance the Model Gateway already records, without a parallel ledger", () => {
    const call = (costUsd: number, tokens: number) => ({ at: "2026-11-17T00:00:00.000Z", provider: "chatgpt_subscription", model: "opus", tier: "subscription" as const, ok: true, costUsd, tokens });
    const tasks = [
      task("verified", [attempt("claude_code", { model: "opus", endedAt: "2026-11-17T00:05:00.000Z", modelCalls: [call(0.12, 1000)] })]),
      task("verified", [attempt("claude_code", { model: "opus", endedAt: "2026-11-17T00:05:00.000Z", modelCalls: [call(0.08, 500)] })])
    ];
    const [row] = modelPerformanceReport(tasks);
    expect(row.totalCostUsd).toBeCloseTo(0.2);
    expect(row.totalTokens).toBe(1500);
  });

  it("leaves cost/tokens undefined rather than a fabricated zero when no attempt recorded a metered call", () => {
    const [row] = modelPerformanceReport([task("verified", [attempt("local_route", { model: "nemotron-70b", endedAt: "2026-11-17T00:05:00.000Z" })])]);
    expect(row.totalCostUsd).toBeUndefined();
    expect(row.totalTokens).toBeUndefined();
  });
});

describe("modelPerformanceLines (point 6: the existing morning digest, not a new channel)", () => {
  it("says plainly that there is not enough verified evidence yet, instead of a false reading", () => {
    const rows = modelPerformanceReport([task("verified", [attempt("local_route", { model: "nemotron-70b", endedAt: "2026-11-17T00:05:00.000Z" })])]);
    expect(modelPerformanceLines(rows)).toEqual(["Модели по измеренному качеству: пока недостаточно проверенных попыток (нужно ≥3 на пару модель/тип задачи)."]);
  });

  it("names the model and its measured rate once the sample is large enough, best rate first", () => {
    const tasks = [
      task("verified", [attempt("local_route", { model: "nemotron-70b", endedAt: "2026-11-17T00:05:00.000Z" })]),
      task("verified", [attempt("local_route", { model: "nemotron-70b", endedAt: "2026-11-17T00:05:00.000Z" })]),
      task("verified", [attempt("local_route", { model: "nemotron-70b", endedAt: "2026-11-17T00:05:00.000Z" })]),
      task("failed", [attempt("local_route", { model: "astra-pro", outcome: "failed" })]),
      task("failed", [attempt("local_route", { model: "astra-pro", outcome: "failed" })]),
      task("failed", [attempt("local_route", { model: "astra-pro", outcome: "failed" })])
    ];
    const lines = modelPerformanceLines(modelPerformanceReport(tasks));
    expect(lines[0]).toBe("Модели по измеренному качеству (самообучение выбора моделей):");
    expect(lines[1]).toContain("nemotron-70b — принято 100% из 3 попыток");
    expect(lines[2]).toContain("astra-pro — принято 0% из 3 попыток");
  });

  it("adds the measured $ cost to the line once an attempt recorded one, instead of a separate report", () => {
    const call = { at: "2026-11-17T00:00:00.000Z", provider: "chatgpt_subscription", model: "opus", tier: "subscription" as const, ok: true, costUsd: 1.5, tokens: 10_000 };
    const tasks = [
      task("verified", [attempt("claude_code", { model: "opus", endedAt: "2026-11-17T00:05:00.000Z", modelCalls: [call] })]),
      task("verified", [attempt("claude_code", { model: "opus", endedAt: "2026-11-17T00:05:00.000Z", modelCalls: [call] })]),
      task("verified", [attempt("claude_code", { model: "opus", endedAt: "2026-11-17T00:05:00.000Z", modelCalls: [call] })])
    ];
    const lines = modelPerformanceLines(modelPerformanceReport(tasks));
    expect(lines[1]).toContain("$4.50");
    expect(lines[1]).toContain("30000 токенов");
  });
});

describe("shadowRoutingRecommendation (shadow mode: predicts, never selects)", () => {
  const candidate = (executorId: string, overrides: Partial<RouteCandidate> = {}): RouteCandidate => ({
    executorId, label: executorId, suitable: true, reasons: [], tier: "local", installed: true, authenticated: true, available: true, ...overrides
  });

  it("falls back to the router's own order when there is not enough evidence", () => {
    const recommendation = shadowRoutingRecommendation([candidate("nemotron"), candidate("claude_cli")], [], "text");
    expect(recommendation).toMatchObject({ recommendedExecutorId: "nemotron", agreesWithActual: true, reason: expect.stringMatching(/недостаточно/) });
  });

  it("prefers the executor with the higher measured verified rate once both have enough samples", () => {
    const tasks = [
      ...Array.from({ length: 3 }, () => task("verified", [attempt("nemotron")])),
      ...Array.from({ length: 3 }, () => task("failed", [attempt("claude_cli", { outcome: "failed" })]))
    ];
    const stats = summarizeExecutorPerformance(tasks);
    const recommendation = shadowRoutingRecommendation([candidate("claude_cli"), candidate("nemotron")], stats, "text", { actualExecutorId: "claude_cli" });
    expect(recommendation.recommendedExecutorId).toBe("nemotron");
    expect(recommendation.agreesWithActual).toBe(false);
  });

  it("reports no recommendation when nothing is suitable", () => {
    const recommendation = shadowRoutingRecommendation([candidate("nemotron", { suitable: false })], [], "text");
    expect(recommendation).toMatchObject({ recommendedExecutorId: undefined, agreesWithActual: false });
  });
});
