import { describe, expect, it } from "vitest";
import { compactTaskView } from "./service";
import type { AgentTask } from "../agent-ops/types";

// 13.11.2026: buzha_status was 16 MB for 12 tasks because full browser snapshots and evidence bodies went out.
describe("the Buzha status list is compact", () => {
  it("keeps the latest tool calls and evidence, clipped, and the task itself untouched", () => {
    const big = "x".repeat(50_000);
    const task = { id: "t", attempts: [{ n: 1, baseline: { entries: {} }, toolCalls: Array.from({ length: 80 }, (_, i) => ({ id: String(i), tool: "browser_snapshot", ok: true, at: "", result: { text: big } })) }],
      evidence: Array.from({ length: 50 }, (_, i) => ({ id: String(i), content: big, detail: "ok" })) } as unknown as AgentTask;
    const view = compactTaskView(task);
    expect(view.attempts[0].toolCalls).toHaveLength(30);
    expect(view.attempts[0].toolCalls![29].id).toBe("79");
    expect(String(view.attempts[0].toolCalls![0].result).length).toBeLessThan(2100);
    expect(view.evidence).toHaveLength(20);
    expect(JSON.stringify(view).length).toBeLessThan(150_000);
    expect(task.attempts[0].toolCalls).toHaveLength(80);
  });
});
