import { describe, expect, it } from "vitest";
import type { AgentTask } from "../agent-ops/types";
import type { DiscussionTurn } from "./discussions";
import { canRecoverSecretaryTechnicalFailure, prepareSecretaryTechnicalRecovery } from "./recovery";

const task = (overrides: Partial<AgentTask> = {}) => ({
  agentId: "app:secretary",
  cancelRequestedAt: undefined,
  effects: [],
  spec: { dispatch: "auto", acceptance: ["read context.json"], budget: { subscriptionRuns: 3 } },
  attempts: [{ outcome: "failed", failureClass: "process", executor: "jabberwock" }],
  excludedExecutors: {},
  ...overrides
} as unknown as AgentTask);
const turn = (overrides: Partial<DiscussionTurn> = {}) => ({ status: "error", ...overrides } as DiscussionTurn);

describe("Secretary technical recovery boundary", () => {
  it("allows exactly one own automatic technical retry", () => {
    expect(canRecoverSecretaryTechnicalFailure(task(), turn())).toBe(true);
    expect(canRecoverSecretaryTechnicalFailure(task(), turn({ recoveryAttempts: 1 }))).toBe(false);
  });

  it.each([
    ["acceptor rejection", { attempts: [{ outcome: "succeeded", executor: "codex_cli" }] }],
    ["manual owner choice", { spec: { dispatch: "manual" } }],
    ["cancelled", { cancelRequestedAt: "now" }],
    ["unknown external effect", { effects: [{ state: "unknown" }] }],
    ["unknown outcome", { attempts: [{ outcome: "unknown", failureClass: "network" }] }],
  ])("does not retry %s", (_name, overrides) => {
    expect(canRecoverSecretaryTechnicalFailure(task(overrides as Partial<AgentTask>), turn())).toBe(false);
  });

  it("does not alter acceptance or quota inputs", () => {
    const input = task();
    const acceptance = structuredClone(input.spec.acceptance);
    const budget = structuredClone(input.spec.budget);
    expect(canRecoverSecretaryTechnicalFailure(input, turn())).toBe(true);
    expect(input.spec.acceptance).toEqual(acceptance);
    expect(input.spec.budget).toEqual(budget);
  });

  it("excludes only the failed automatic executor and releases an automatic pin", () => {
    const input = task({ spec: { goal: "answer", dispatch: "auto", executor: "jabberwock", acceptance: ["read context.json"], budget: { subscriptionRuns: 3 } } });
    prepareSecretaryTechnicalRecovery(input);
    expect(input.excludedExecutors).toEqual({ jabberwock: expect.stringContaining("технический отказ") });
    expect(input.spec.executor).toBe("auto");
    expect(input.spec.dispatch).toBe("auto");
  });

  it("does not rewrite an owner-selected manual executor", () => {
    const input = task({ spec: { goal: "answer", dispatch: "manual", executor: "codex_cli", acceptance: ["read context.json"], budget: { subscriptionRuns: 3 } } });
    prepareSecretaryTechnicalRecovery(input);
    expect(input.excludedExecutors).toEqual({});
    expect(input.spec.executor).toBe("codex_cli");
  });
});
