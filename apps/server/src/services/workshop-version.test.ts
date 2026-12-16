import { describe, expect, it } from "vitest";
import { compareSources } from "./workshop-version";
import { operationDiagnostics } from "./sentinel-operations";
import type { AgentTask } from "../agent-ops/types";

describe("Workshop diagnostics", () => {
  it("distinguishes changed inputs from missing stamps", () => {
    const hash = "a".repeat(64);
    expect(compareSources(hash, hash)).toBe("ok");
    expect(compareSources(hash, "b".repeat(64))).toBe("warning");
    expect(compareSources(hash)).toBe("unknown");
    expect(compareSources("manual", "manual")).toBe("unknown");
  });
  it("reports only counts, ignores heartbeat timestamps and keeps manual work out of stalled tasks", () => {
    const now = Date.parse("2026-12-15T02:00:00Z");
    const task = { title: "private", attempts: [{ startedAt: "2026-12-15T00:00:00Z" }],
      state: "running", updatedAt: new Date(now).toISOString() } as AgentTask;
    const report = operationDiagnostics({
      tasks: [task, { ...task, state: "unknown_outcome" }, { ...task, state: "paused" }],
      incomplete: false, locks: [{ state: "suspect" }], jobs: [{ lastOk: false }, { lastOk: true }],
    }, now);
    expect(report).toMatchObject({ queue: { state: "warning", stalled: 1, uncertain: 1, running: 1 },
      locks: { state: "warning", suspect: 1 }, schedules: { state: "warning", failed: 1 } });
    expect(JSON.stringify(report)).not.toContain("private");
    expect(operationDiagnostics(undefined, now).queue.state).toBe("unknown");
    expect(operationDiagnostics({ tasks: [], locks: [], jobs: [], incomplete: true }, now).queue.state).toBe("warning");
  });
});
