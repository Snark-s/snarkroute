import { describe, expect, it } from "vitest";
import type { AgentTask, Attempt } from "../agent-ops/types";
import {
  buildModelOutcomeReport,
  compareShadowRecommendation,
  modelAttemptOutcomes,
  modelTaskOutcomes,
  shadowModelRecommendation
} from "./model-outcome-stats";

type TaskFixture = {
  id: string;
  kind: "code_edit" | "analysis" | "text";
  state: "verified" | "failed";
  model?: string;
  provider?: string;
  executor?: string;
  attempts?: Attempt[];
  usage?: Record<string, number>;
  cost?: number;
};

function task(fixture: TaskFixture): AgentTask {
  const executor = fixture.executor ?? "local_route";
  const attempts = fixture.attempts ?? [{
    n: 1,
    executor,
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:01:00.000Z",
    outcome: fixture.state === "verified" ? "succeeded" : "failed",
    model: fixture.model,
    provider: fixture.provider
  }];
  return {
    id: fixture.id,
    spec: { goal: "goal", requirements: { kind: fixture.kind } },
    title: fixture.id,
    state: fixture.state,
    reason: "",
    agentId: "agent",
    chain: { rootTaskId: fixture.id, depth: 0, agents: [], fingerprints: [] },
    fingerprint: "fingerprint",
    priority: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:01:00.000Z",
    excludedExecutors: {},
    lockKeys: [],
    attempts,
    result: {
      summary: "",
      executor,
      model: fixture.model,
      changedFiles: [],
      checks: [],
      usage: fixture.usage,
      cost: { tier: "local", providerCost: fixture.cost ?? 0, note: "" }
    }
  } as AgentTask;
}

const attempt = (n: number, model: string, outcome: Attempt["outcome"], failureClass?: Attempt["failureClass"]): Attempt => ({
  n,
  executor: "executor",
  startedAt: `2026-01-01T00:0${n}:00.000Z`,
  endedAt: `2026-01-01T00:0${n}:30.000Z`,
  outcome,
  failureClass,
  model
});

describe("measured model outcomes from the existing task base", () => {
  it("groups verified results, tokens and provider cost by task type and model", () => {
    const tasks = [
      task({ id: "n1", kind: "code_edit", state: "verified", model: "nemotron", usage: { total_tokens: 100 } }),
      task({ id: "n2", kind: "code_edit", state: "verified", model: "nemotron", usage: { total_tokens: 100 } }),
      task({ id: "n3", kind: "code_edit", state: "verified", model: "nemotron", usage: { total_tokens: 100 } }),
      task({ id: "a1", kind: "code_edit", state: "verified", model: "astra-pro", usage: { total_tokens: 300 }, cost: 0.01 }),
      task({ id: "a2", kind: "code_edit", state: "failed", model: "astra-pro", usage: { total_tokens: 300 }, cost: 0.01 }),
      task({ id: "a3", kind: "code_edit", state: "failed", model: "astra-pro", usage: { total_tokens: 300 }, cost: 0.01 })
    ];

    const report = buildModelOutcomeReport(tasks, { now: new Date("2026-01-02T00:00:00.000Z") });

    expect(report).toMatchObject({ generatedAt: "2026-01-02T00:00:00.000Z", tasks: 6 });
    const codeEdit = report.taskTypes.find((entry) => entry.taskType === "code_edit");
    expect(codeEdit?.tasks).toBe(6);
    expect(codeEdit?.models.find((model) => model.model === "nemotron")).toMatchObject({
      tasks: 3, verified: 3, successRate: 1, attempts: 3, failedAttempts: 0,
      totalTokens: 300, totalProviderCostUsd: 0, avgProviderCostUsd: 0
    });
    expect(codeEdit?.models.find((model) => model.model === "astra-pro")).toMatchObject({
      tasks: 3, verified: 1, successRate: 0.333333, attempts: 3, failedAttempts: 2,
      totalTokens: 900, totalProviderCostUsd: 0.03, avgProviderCostUsd: 0.01
    });
  });

  it("keeps a failed cheaper model visible after an escalation to a stronger one", () => {
    const escalated = task({
      id: "e1",
      kind: "code_edit",
      state: "verified",
      model: "strong",
      cost: 0.02,
      attempts: [attempt(1, "cheap", "failed", "verification"), attempt(2, "strong", "succeeded")]
    });

    const report = buildModelOutcomeReport([escalated]);
    const models = report.taskTypes[0].models;

    expect(modelTaskOutcomes([escalated])[0]).toMatchObject({ model: "strong", verified: true, attempts: 2, escalated: true });
    expect(models.find((model) => model.model === "strong")).toMatchObject({ tasks: 1, verified: 1, attempts: 1 });
    expect(models.find((model) => model.model === "cheap")).toMatchObject({
      tasks: 0, attempts: 1, failedAttempts: 1, failureRate: 1, failureClasses: { verification: 1 }
    });
    expect(modelAttemptOutcomes([escalated]).map((entry) => [entry.model, entry.ok])).toEqual([["cheap", false], ["strong", true]]);
  });

  it("recommends the measured best model and breaks equal quality by lower cost", () => {
    const tasks = [
      task({ id: "p1", kind: "analysis", state: "verified", model: "pricey", cost: 0.01 }),
      task({ id: "p2", kind: "analysis", state: "verified", model: "pricey", cost: 0.01 }),
      task({ id: "p3", kind: "analysis", state: "verified", model: "pricey", cost: 0.01 }),
      task({ id: "c1", kind: "analysis", state: "verified", model: "cheap", cost: 0.001 }),
      task({ id: "c2", kind: "analysis", state: "verified", model: "cheap", cost: 0.001 }),
      task({ id: "c3", kind: "analysis", state: "verified", model: "cheap", cost: 0.001 })
    ];

    const recommendation = shadowModelRecommendation(buildModelOutcomeReport(tasks), "analysis");

    expect(recommendation).toMatchObject({
      taskType: "analysis", model: "cheap", expectedSuccessRate: 1, expectedCostUsd: 0.001, samples: 3
    });
    expect(recommendation?.reason).toContain("3/3 verified");
  });

  it("does not recommend a model without enough measured tasks", () => {
    const report = buildModelOutcomeReport([
      task({ id: "only", kind: "text", state: "verified", model: "astra-pro" })
    ]);

    expect(shadowModelRecommendation(report, "text")).toBeUndefined();
    expect(shadowModelRecommendation(report, "text", { minSamples: 1 })).toMatchObject({ model: "astra-pro", samples: 1 });
  });

  it("compares a shadow prediction with the actual independent result", () => {
    const report = buildModelOutcomeReport([
      task({ id: "n1", kind: "code_edit", state: "verified", model: "nemotron" }),
      task({ id: "n2", kind: "code_edit", state: "verified", model: "nemotron" }),
      task({ id: "n3", kind: "code_edit", state: "verified", model: "nemotron" })
    ]);
    const recommendation = shadowModelRecommendation(report, "code_edit");
    expect(recommendation).toBeDefined();

    expect(compareShadowRecommendation(recommendation!, { taskType: "code_edit", model: "nemotron", verified: true })).toMatchObject({
      agreed: true, expectedVerified: true, actualVerified: true, predictionMatched: true
    });
    expect(compareShadowRecommendation(recommendation!, { taskType: "code_edit", model: "astra-pro", verified: false })).toMatchObject({
      agreed: false, expectedVerified: true, actualVerified: false, predictionMatched: false
    });
  });
});
