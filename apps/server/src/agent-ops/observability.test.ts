import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentOpsObservability } from "./observability";
import { AgentOpsStore } from "./store";
import type { AgentIdentity } from "./types";

const identity: AgentIdentity = { id: "app:test", kind: "app", label: "test", taskId: undefined,
  policy: { id: "test", level: 3, allowedExecutors: [], maxDelegationDepth: 3, chainBudget: { tasks: 10, wallMinutes: 10, subscriptionRuns: 0 }, workspaceRoots: [], maxPriority: 1, canSetComputerMode: false, canUseHeavyGpu: false, dailyTaskLimit: 10 } };

describe("agent ops observability projection", () => {
  it("builds a filtered timeline and redacts secrets from existing events", async () => {
    const store = new AgentOpsStore(await mkdtemp(join(tmpdir(), "agent-observability-")));
    // The store skips task files without spec and attempts (it never guesses a missing identity).
    const task = { id: "task-1", title: "demo", state: "running", reason: "", agentId: "app:test", spec: { title: "demo" }, attempts: [], chain: { rootTaskId: "task-1", agents: ["app:test"], fingerprints: [], depth: 0 }, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z" } as any;
    await store.saveTask(task);
    await store.appendEvent(task.id, { at: "2026-01-01T00:00:01.000Z", type: "tool_call", message: "authorization=abc123", data: { tool: "demo", apiKey: "secret" } });
    const result = await new AgentOpsObservability(store).snapshot(identity, { taskId: task.id });
    expect(result.timeline).toHaveLength(1);
    expect(result.timeline[0].message).toContain("[REDACTED]");
    expect(result.timeline[0].data?.apiKey).toBe("[REDACTED]");
    expect(result.nodes.some(node => node.id === "tool:demo")).toBe(true);
  });
});
