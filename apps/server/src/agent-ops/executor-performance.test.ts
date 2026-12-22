import { describe, expect, it } from "vitest";
import { executorPerformanceReport, isTestTask, measuredAcceptance, shadowRoutingRecommendation, summarizeExecutorPerformance, taskProgress, waitsForQuota, workshopPerformanceReport } from "./executor-performance";
import type { AgentTask, Attempt, TaskState } from "./types";
import { inferTaskKind, type RouteCandidate } from "./router";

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

describe("workshopPerformanceReport", () => {
  const now = Date.parse("2026-11-18T00:00:00.000Z");

  it("counts completed tasks separately from retries, returns, smoke tests and cancellations", () => {
    const accepted = task("verified", [
      attempt("first", { n: 1, outcome: "failed", failureClass: "process", endedAt: "2026-11-17T00:05:00.000Z" }),
      attempt("second", { n: 2, model: "selected-model", startedAt: "2026-11-17T00:10:00.000Z", outcome: "succeeded", endedAt: "2026-11-17T00:15:00.000Z" }),
    ]);
    const failed = task("failed", [attempt("first", { outcome: "failed", failureClass: "timeout", endedAt: "2026-11-17T00:06:00.000Z" })], "code_edit");
    const smoke = { ...failed, id: "smoke-task", spec: { ...failed.spec, idempotencyKey: "smoke-auto-42" } };
    const cancelled = { ...failed, id: "cancelled-task", state: "cancelled" as const };
    const old = { ...failed, id: "old-task", finishedAt: "2026-10-17T00:00:00.000Z" };
    const report = workshopPerformanceReport([accepted, failed, smoke, cancelled, old], { period: "day", now, projectFor: task => task.id === accepted.id ? "Demo project" : undefined });
    expect(report.overall).toMatchObject({ tasks: 2, verified: 1, failed: 1, attempts: 3, retries: 1, successRate: 0.5, firstAttemptSuccessRate: 0, averageWorkMinutes: 8 });
    expect(report).toMatchObject({ cancelledTasks: 1, testTasks: 1, failureCauses: { timeout: 1 } });
    expect(report.byExecutor).toContainEqual(expect.objectContaining({ key: "second", stats: expect.objectContaining({ verified: 1 }) }));
    expect(report.byProject).toContainEqual(expect.objectContaining({ key: "Demo project", stats: expect.objectContaining({ verified: 1 }) }));
    expect(report.byModel).toContainEqual(expect.objectContaining({ key: "selected-model", stats: expect.objectContaining({ verified: 1 }) }));
    expect(report.overall.averageQuotaWaitMinutes).toBeUndefined();
    expect(report.overall.acceptedCostUsd).toBeUndefined();
  });


  it("recognizes explicit task and chain budget stops independently of stale reviewer messages", () => {
    const failed = (reason: string) => ({ ...task("failed", [
      attempt("runner", { outcome: "succeeded", endedAt: "2026-11-17T00:06:00.000Z" }),
    ]), reason });
    const report = workshopPerformanceReport([
      failed("Исчерпаны все способы (3) без принятого результата: Технический бюджет задачи исчерпан: нет времени."),
      failed("Исчерпаны все способы (1) без принятого результата: Технический бюджет подписочных шагов исчерпан; владельцу решение не требуется."),
      failed("Исчерпаны все способы (2) без принятого результата: Исчерпан автоматический потолок подписочных запусков цепочки; защита от повторов сохранена."),
      failed("Исчерпаны все способы (2) без принятого результата: проверка не завершена."),
      failed("Входное описание содержит пример: Технический бюджет задачи исчерпан"),
    ], { period: "day", now });
    expect(report.failureHistory.byCause).toEqual({ budget: 3, unknown: 2 });
    expect(report.failureCauses).toEqual(report.failureHistory.byCause);
  });

  it("requires the final diagnosis to match an inconclusive review of this attempt", () => {
    const reason = "Проверка не подтвердила результат";
    const failed = task("failed", [attempt("runner", { outcome: "succeeded", endedAt: "2026-11-17T00:06:00.000Z" })]);
    failed.reason = "Исчерпаны все способы (2) без принятого результата: " + reason + ". Нужна диагностика.";
    const review = { decision: "continue", attempt: 1, reason, criteria: [{ criterionId: "answer", status: "unverifiable" }] } as NonNullable<AgentTask["reviews"]>[number];
    const report = workshopPerformanceReport([
      { ...failed, reviews: [review] },
      { ...failed, reviews: [{ ...review, attempt: 0 }] },
      { ...failed, reviews: [{ ...review, decision: "wait_resource" }] },
      { ...failed, reviews: [review], reason: "Отмечено как ошибка" },
    ], { period: "day", now });
    expect(report.failureHistory.byCause).toEqual({ verification: 1, unknown: 3 });
  });

  it("reports all available failures separately from the selected period", () => {
    const failure = task("failed", [attempt("runner", { outcome: "failed", failureClass: "timeout", endedAt: "2026-11-17T00:06:00.000Z" })]);
    const historical = {
      ...failure,
      id: "old-failure",
      finishedAt: "2026-01-17T00:00:00.000Z",
      attempts: [
        attempt("runner", { outcome: "failed", failureClass: "auth" }),
        attempt("runner", { n: 2, outcome: "unknown", resourceWait: true }),
        attempt("runner", { n: 3, outcome: "failed", failureClass: "auth" }),
      ],
    };
    const undated = { ...failure, id: "undated", finishedAt: undefined, attempts: [attempt("runner", { outcome: "failed" })] };
    const smoke = { ...failure, id: "smoke-failure", spec: { ...failure.spec, idempotencyKey: "local-smoke-before-2026" } };
    const cancelled = { ...failure, id: "cancelled", state: "cancelled" as const };
    const report = workshopPerformanceReport([failure, historical, undated, smoke, cancelled], { period: "day", now });

    expect(report.failureCauses).toEqual({ timeout: 1 });
    expect(report.failureHistory).toEqual({
      totalFailures: 4, testFailures: 1, undatedFailures: 1,
      failuresWithRetries: 1, retries: 1,
      byCause: { authorization: 1, timeout: 1, unknown: 1 },
    });
  });

  it("does not publish a partial paid bill as the full price or unresolved waits as measured zero", () => {
    const call = { at: "2026-11-17T01:00:00Z", provider: "recorded", model: "M", ok: true, tier: "paid" as const };
    const item = task("verified", [attempt("runner", { endedAt: "2026-11-17T01:20:00Z", modelCalls: [{ ...call, costUsd: 0.25 }, call] })]);
    const eventsByTaskId = new Map([[item.id, [
      { type: "submitted", at: item.createdAt, message: "" },
      { type: "blocked", at: "2026-11-17T00:10:00Z", message: "", data: { state: "blocked" } },
      { type: "finished", at: "2026-11-17T01:20:00Z", message: "", data: { state: "verified" } },
    ]]]);
    const { overall } = workshopPerformanceReport([item], { period: "week", now, eventsByTaskId });
    expect(overall.acceptedCostUsd).toBeUndefined();
    expect(overall.acceptedCostSamples).toBe(0);
    expect(overall.averageOwnerWaitMinutes).toBeUndefined();
    expect(overall.quotaWaitSamples).toBe(1);
  });

  it("uses recorded waiting intervals and costs, leaving missing history out of averages", () => {
    const item = task("verified", [attempt("runner", {
      endedAt: "2026-11-17T01:20:00.000Z", startedAt: "2026-11-17T01:00:00.000Z",
      modelCalls: [{ at: "2026-11-17T01:10:00.000Z", provider: "recorded", model: "recorded", ok: true, tier: "paid", costUsd: 0.12 }]
    })]);
    const eventsByTaskId = new Map([[item.id, [
      { type: "submitted", at: item.createdAt, message: "" },
      { type: "waiting", at: "2026-11-17T00:10:00.000Z", message: "Исчерпана квота", data: { state: "waiting_executor" } },
      { type: "acceptor_blocked", at: "2026-11-17T00:35:00.000Z", message: "", data: { state: "blocked", ownerReason: "owner_decision" } },
      { type: "started", at: "2026-11-17T01:00:00.000Z", message: "", data: { state: "running" } },
      { type: "finished", at: "2026-11-17T01:20:00.000Z", message: "", data: { state: "verified" } },
    ]]]);
    const { overall } = workshopPerformanceReport([item], { period: "week", now, eventsByTaskId });
    expect(overall).toMatchObject({ averageWorkMinutes: 20, quotaWaitSamples: 1, averageQuotaWaitMinutes: 25, averageOwnerWaitMinutes: 25, acceptedCostUsd: 0.12, acceptedCostSamples: 1, firstAttemptSuccessRate: 1 });
  });
});

describe("taskProgress", () => {
  it("does not move progress forward when a waiting review only rechecks the same file", () => {
    const pending = task("awaiting_verification", [attempt("runner")]);
    const first = { id: "a", criterionId: "published", attempt: 1, revision: 1, checkIndex: 0,
      observedAt: "2026-11-17T00:00:10.000Z", ok: true, independent: true as const, source: "file", detail: "ok", digest: "same" };
    const later = { ...first, id: "b", observedAt: "2026-11-17T00:10:10.000Z" };
    pending.evidence = [first, later];
    expect(taskProgress(pending)?.at).toBe(first.observedAt);
    for (const changed of [{ digest: "new" }, { source: "other" }, { attempt: 2 }, { revision: 2 }, { criterionId: "second" }]) {
      pending.evidence = [first, { ...later, ...changed }];
      expect(taskProgress(pending)?.at).toBe(later.observedAt);
    }
    pending.evidence = [first, { ...first, ok: false }, later];
    expect(taskProgress(pending)?.at).toBe(later.observedAt);
  });

  it("ignores mutable timestamps, failed calls and mere process existence, then uses verified tool evidence", () => {
    const running = task("running", [attempt("runner", { pid: 40 })]);
    running.updatedAt = "2026-11-17T01:10:00.000Z";
    running.attempts[0]!.toolCalls = [{ id: "receipt", attempt: 1, at: "2026-11-17T00:00:10.000Z", tool: "fixture", arguments: {}, ok: false, result: {} }];
    expect(taskProgress(running)).toBeUndefined();
    running.attempts[0]!.toolCalls[0]!.ok = true;
    expect(taskProgress(running)).toEqual({ kind: "tool_result", at: "2026-11-17T00:00:10.000Z" });
  });
});

describe("evidence of the queue's own work", () => {
  const now = Date.parse("2026-11-17T12:00:00.000Z");
  const at = (time: string) => `2026-11-17T${time}:00.000Z`;

  it("reads the kind of a wait from the journal and understands the older words", () => {
    expect(["Codex: достигнут резерв владельца (неделя, расход 97%)", "Отчёт о квотах подписки устарел", "лимит подписки исчерпан до 10:00", "дневной лимит запусков SnarkRoute (5) исчерпан"].map(waitsForQuota)).toEqual([true, true, true, true]);
    expect(["Codex CLI: занят: 1 из 1 параллельных запусков", "Технический бюджет исчерпан; это не квота провайдера.", "это не утверждение о квоте провайдера."].map(waitsForQuota)).toEqual([false, false, false]);
    const item = task("verified", [attempt("runner", { endedAt: at("01:20") })]);
    const report = (data: Record<string, unknown>) => workshopPerformanceReport([item], { period: "week", now, eventsByTaskId: new Map([[item.id, [
      { type: "submitted", at: item.createdAt, message: "" }, { type: "waiting", at: at("00:10"), message: "Исчерпана квота", data: { state: "waiting_executor", ...data } },
      { type: "started", at: at("00:40"), message: "", data: { state: "running" } }, { type: "finished", at: at("01:20"), message: "", data: { state: "verified" } }]]]) }).overall;
    expect(report({ waitKind: "quota" }).averageQuotaWaitMinutes).toBe(30);
    expect(report({ waitKind: "executor" }).averageQuotaWaitMinutes).toBe(0);
    expect(report({}).averageQuotaWaitMinutes).toBe(30);
  });

  it("counts recoveries only of accepted work the owner did not touch afterwards, and every kind of his interference", () => {
    const events = [
      { type: "submitted", at: at("00:00"), message: "" }, { type: "retry", at: at("00:10"), message: "", data: { state: "queued" } },
      { type: "state", at: at("00:20"), message: "", data: { state: "paused", by: "owner", action: "pause" } }, { type: "state", at: at("00:30"), message: "", data: { state: "queued", by: "owner", action: "resume" } },
      { type: "state", at: at("00:31"), message: "", data: { state: "queued", by: "app:tove", action: "resume" } },
      { type: "fallback", at: at("00:40"), message: "", data: { state: "queued" } }, { type: "restart", at: at("00:50"), message: "", data: { state: "awaiting_verification" } },
      { type: "finished", at: at("01:20"), message: "", data: { state: "verified" } },
    ];
    const done = task("verified", [attempt("runner", { endedAt: at("01:20") })]), failed = { ...task("failed", [attempt("runner", { endedAt: at("01:20"), outcome: "failed" })]), id: "failed" };
    const report = workshopPerformanceReport([done, failed], { period: "week", now, eventsByTaskId: new Map([[done.id, events], [failed.id, events]]) });
    expect(report.byExecutor).toHaveLength(1);
    expect(report.overall).toMatchObject({ observedAutomaticRecoveries: 2, recoveredTasks: 1, ownerInterventions: 4 });
  });

  it("recognises the same fault again by its text, whatever the numbers and result were", () => {
    const broken = (n: number, error: string) => attempt("runner", { n, outcome: "failed", failureClass: "process", error, endedAt: at("01:20") });
    const item = task("failed", [broken(1, "Маршрут route_1 остановился: Step exhausted"), broken(2, "Маршрут route_1 остановился: Step exhausted"), broken(3, "Сеть недоступна")]);
    expect(workshopPerformanceReport([item], { period: "week", now }).overall.repeatedFailures).toBe(1);
  });

  it("shows accepted work that needed no payment as zero, not as an unknown price", () => {
    const free = task("verified", [attempt("runner", { endedAt: at("01:20") })]);
    const known = { ...free, id: "known", result: { summary: "", executor: "runner", changedFiles: [], checks: [], cost: { tier: "subscription" as const, providerCost: 0, note: "" } } };
    expect(workshopPerformanceReport([known], { period: "week", now }).overall).toMatchObject({ acceptedCostUsd: 0, acceptedCostSamples: 1, acceptedUnpaid: 1 });
    expect(workshopPerformanceReport([{ ...free, result: undefined }], { period: "week", now }).overall.acceptedCostUsd).toBeUndefined();
  });

  it("recognises the system's own checks of every past form and leaves real work alone", () => {
    const item = (idempotencyKey: string, agentId = "mcp:codex-mcp-client") => ({ agentId, spec: { goal: "x", idempotencyKey } }) as never;
    for (const key of ["mcp-smoke-1793300555984", "a7-claude-code-smoke-2026-11-04", "antigravity-study-20261128-opencode-smoke-v1", "factory-live-factory-live-1793352880", "live-resource-wall-proof:g-1:v1", "jabberwock-check-20261209-shout", "smoke-1", "local-smoke-2"]) expect([key, isTestTask(item(key))]).toEqual([key, true]);
    expect(isTestTask(item("queue-v3", "mcp:snarkcompute-smoke"))).toBe(true);
    for (const key of ["sd-reinstall-integration-20261110-code-v1", "smokey-mountains-poster", "buzha:message:129", "task-commit-existing-v1"]) expect([key, isTestTask(item(key))]).toEqual([key, false]);
  });

  it("measures only judged work: a closed subscription is not a refusal", () => {
    const refused = Array.from({ length: 6 }, (_, i) => ({ ...task("failed", [attempt("a", { outcome: "failed", failureClass: "verification", endedAt: at("01:20") })]), id: `r${i}`, updatedAt: at("01:20") }));
    const closed = Array.from({ length: 9 }, (_, i) => ({ ...task("failed", [attempt("a", { outcome: "failed", failureClass: "quota_exhausted", endedAt: at("01:20") })]), id: `c${i}`, updatedAt: at("01:20") }));
    const kind = inferTaskKind(refused[0].spec);
    expect(measuredAcceptance([...refused, ...closed] as never, now)("a", kind)).toEqual({ accepted: 0, judged: 6 });
    expect(measuredAcceptance(refused as never, now + 90 * 86_400_000)("a", kind)).toBeUndefined();
  });
});
