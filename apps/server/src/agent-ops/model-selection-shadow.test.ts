import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginModelSelectionShadow, observeModelSelectionReview } from "./model-selection-shadow";
import { AgentOpsStore } from "./store";
import type { AcceptanceReview, AgentTask } from "./types";

describe("model selection shadow observation", () => {
  it("persists recommendation and independent acceptance in the existing task record without changing selection", async () => {
    const directory = await mkdtemp(join(tmpdir(), "snarkroute-shadow-"));
    const store = new AgentOpsStore(directory);
    const id = "t-shadow-real-record";
    const createdAt = "2026-11-15T00:00:00.000Z";
    const task: AgentTask = {
      id, title: "Edit code", spec: { goal: "Edit code", workspace: "C:\\repo" },
      state: "verified", reason: "Accepted", agentId: "owner", priority: 50,
      fingerprint: "shadow", chain: { rootTaskId: id, depth: 0, agents: ["owner"], fingerprints: ["shadow"] },
      createdAt, updatedAt: "2026-11-15T00:00:12.500Z", attempts: [], lockKeys: [], excludedExecutors: {},
      routing: { checkedAt: createdAt, preference: "local", candidates: [], selected: "claude_code" }
    };
    const shadow = beginModelSelectionShadow(task, [
      { executorId: "nemotron", label: "Nemotron", suitable: true, available: true, reasons: [], tier: "local", installed: true, authenticated: true, model: "nemotron-3" },
      { executorId: "claude_code", label: "Claude", suitable: true, available: true, reasons: [], tier: "subscription", installed: true, authenticated: true, model: "opus" }
    ], "2026-11-15T00:00:00.000Z");
    expect(shadow).toMatchObject({ recommendedExecutor: "nemotron", recommendedModel: "nemotron-3", taskKind: "code_edit" });
    expect(task.routing?.selected).toBe("claude_code");
    task.routing!.shadow = { ...shadow!, actualExecutor: "claude_code" };
    task.startedAt = "2026-11-15T00:00:00.000Z";
    task.finishedAt = "2026-11-15T00:00:12.500Z";
    task.attempts.push(
      { n: 1, executor: "claude_code", model: "opus", startedAt: "now", endedAt: "later", outcome: "failed", error: "tool timeout" },
      { n: 2, executor: "claude_code", model: "opus", startedAt: "later", endedAt: "done", outcome: "succeeded" }
    );
    task.result = {
      summary: "done", executor: "claude_code", model: "opus", changedFiles: [], checks: [],
      usage: { inputTokens: 1200, outputTokens: 300 },
      cost: { tier: "subscription", providerCost: 0, note: "subscription" }
    };
    observeModelSelectionReview(task, { id: "review-1", decision: "accept" } as AcceptanceReview);
    await store.saveTask(task);

    const issues: string[] = [];
    const [persisted] = await store.loadTasks(kind => issues.push(kind));
    expect(issues).toEqual([]);
    expect(persisted.id).toBe(id);
    expect(persisted.routing?.selected).toBe("claude_code");
    expect(persisted.routing?.shadow).toMatchObject({
      recommendedExecutor: "nemotron",
      recommendedModel: "nemotron-3",
      taskKind: "code_edit",
      actualExecutor: "claude_code",
      actualModel: "opus",
      reviewId: "review-1",
      accepted: true,
      observation: {
        attempts: 2,
        durationMs: 12_500,
        errors: ["tool timeout"],
        usage: { inputTokens: 1200, outputTokens: 300 },
        providerCost: 0
      }
    });
    await rm(directory, { recursive: true, force: true });
  });
});
