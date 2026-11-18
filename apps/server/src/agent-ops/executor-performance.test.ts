import { describe, expect, it } from "vitest";
import { escalationAdvice, executorEconomyReport, executorPerformanceReport, shadowRoutingAccuracyReport, shadowRoutingRecommendation, summarizeExecutorPerformance } from "./executor-performance";
import type { AgentTask, Attempt, TaskEvent, TaskState } from "./types";
import type { RouteCandidate } from "./router";

let seq = 0;
function task(state: TaskState, attempts: Attempt[], kind: "text" | "code_edit" = "text", tier?: "local" | "subscription"): AgentTask {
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
    lockKeys: [],
    ...(tier ? { result: { summary: "", executor: attempts.at(-1)!.executor, changedFiles: [], checks: [], cost: { tier, providerCost: 0, note: "" } } } : {})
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

describe("shadowRoutingAccuracyReport (point 4: does disagreement actually predict a worse outcome?)", () => {
  function shadowEvent(kind: "text" | "code_edit", agreesWithActual: boolean): TaskEvent {
    return { at: "2026-11-18T00:00:00.000Z", type: "shadow_routing", message: "", data: { kind, agreesWithActual } };
  }

  it("ignores tasks with no verdict yet or no logged shadow event", () => {
    const running = task("running", [attempt("nemotron")]);
    const noShadow = task("verified", [attempt("nemotron")]);
    const events = new Map<string, TaskEvent[]>([[noShadow.id, []]]);
    expect(shadowRoutingAccuracyReport([running, noShadow], events)).toEqual([]);
  });

  it("tallies agreement and verification by task kind, using only the last logged prediction", () => {
    const agreedAndVerified = task("verified", [attempt("nemotron")], "text");
    // Ladder rotation logged two shadow predictions; only the last one was in force when the task finished.
    const earlierDisagreementOverridden = task("verified", [attempt("claude_cli")], "text");
    const disagreedAndFailed = task("failed", [attempt("claude_cli", { outcome: "failed" })], "code_edit");
    const events = new Map<string, TaskEvent[]>([
      [agreedAndVerified.id, [shadowEvent("text", true)]],
      [earlierDisagreementOverridden.id, [shadowEvent("text", false), shadowEvent("text", true)]],
      [disagreedAndFailed.id, [shadowEvent("code_edit", false)]]
    ]);
    const report = shadowRoutingAccuracyReport([agreedAndVerified, earlierDisagreementOverridden, disagreedAndFailed], events);
    expect(report).toEqual([
      { kind: "code_edit", agreed: 0, agreedVerified: 0, disagreed: 1, disagreedVerified: 0 },
      { kind: "text", agreed: 2, agreedVerified: 2, disagreed: 0, disagreedVerified: 0 }
    ]);
  });
});

describe("escalationAdvice (point 5: measured evidence attached to the existing escalation ladder)", () => {
  const candidate = (executorId: string, overrides: Partial<RouteCandidate> = {}): RouteCandidate => ({
    executorId, label: executorId, suitable: true, reasons: [], tier: "local", installed: true, authenticated: true, available: true, ...overrides
  });

  it("names a stronger alternative once both have enough measured samples", () => {
    const tasks = [
      ...Array.from({ length: 3 }, () => task("failed", [attempt("nemotron", { outcome: "failed" })])),
      ...Array.from({ length: 3 }, () => task("verified", [attempt("claude_opus")]))
    ];
    const stats = summarizeExecutorPerformance(tasks);
    const advice = escalationAdvice(stats, "text", "nemotron", [candidate("nemotron"), candidate("claude_opus")]);
    expect(advice).toMatchObject({ failingExecutorId: "nemotron", strongerExecutorId: "claude_opus" });
    expect(advice.failingVerifiedRate).toBeCloseTo(0);
    expect(advice.strongerVerifiedRate).toBeCloseTo(1);
    expect(advice.reason).toContain("nemotron");
    expect(advice.reason).toContain("claude_opus");
  });

  it("never names an alternative without enough measured samples (no invented preference)", () => {
    const tasks = [task("failed", [attempt("nemotron", { outcome: "failed" })]), task("verified", [attempt("claude_opus")])];
    const stats = summarizeExecutorPerformance(tasks);
    const advice = escalationAdvice(stats, "text", "nemotron", [candidate("nemotron"), candidate("claude_opus")]);
    expect(advice.strongerExecutorId).toBeUndefined();
    expect(advice.reason).toContain("недостаточно");
  });

  it("does not consider the failing executor itself a stronger alternative", () => {
    const tasks = Array.from({ length: 3 }, () => task("verified", [attempt("nemotron")]));
    const stats = summarizeExecutorPerformance(tasks);
    const advice = escalationAdvice(stats, "text", "nemotron", [candidate("nemotron")]);
    expect(advice.strongerExecutorId).toBeUndefined();
  });
});

describe("executorEconomyReport (point 6: does Nemotron do as well as Astra/Opus, and what does that save?)", () => {
  it("reports a local executor as an economy win when it verifies at least as often as the best subscription executor", () => {
    const tasks = [
      ...Array.from({ length: 3 }, () => task("verified", [attempt("nemotron")], "text", "local")),
      ...Array.from({ length: 3 }, () => task("verified", [attempt("claude_opus")], "text", "subscription"))
    ];
    const rows = executorPerformanceReport(tasks);
    const economy = executorEconomyReport(rows);
    expect(economy).toEqual([{ kind: "text", localExecutorId: "nemotron", localVerifiedRate: 1, localAttempts: 3, subscriptionExecutorId: "claude_opus", subscriptionVerifiedRate: 1, subscriptionAttempts: 3 }]);
  });

  it("does not report an economy win when the local executor verifies worse than the best subscription executor", () => {
    const tasks = [
      ...Array.from({ length: 3 }, () => task("failed", [attempt("nemotron", { outcome: "failed" })], "text", "local")),
      ...Array.from({ length: 3 }, () => task("verified", [attempt("claude_opus")], "text", "subscription"))
    ];
    const rows = executorPerformanceReport(tasks);
    expect(executorEconomyReport(rows)).toEqual([]);
  });

  it("stays silent below the minimum sample size (no invented economy claim)", () => {
    const tasks = [task("verified", [attempt("nemotron")], "text", "local"), task("verified", [attempt("claude_opus")], "text", "subscription")];
    const rows = executorPerformanceReport(tasks);
    expect(executorEconomyReport(rows)).toEqual([]);
  });
});
