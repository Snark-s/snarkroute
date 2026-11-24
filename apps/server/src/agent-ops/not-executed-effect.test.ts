import { describe, expect, it } from "vitest";
import { notExecuted } from "./tasks";
import type { AgentTask, Attempt, EffectRecord } from "./types";

// 21–24.11.2026: two Buzha steps reserved browser_navigate, the call came back failed, the attempt ran out of model
// turns and ended on its own — and the tasks parked in unknown_outcome; one held Chrome Profile 13 for three days.
describe("a reserved tool action that provably did not happen", () => {
  const effect = (attempt = 1): EffectRecord => ({ key: "tool:abc", description: "browser_navigate", state: "started", attempt,
    check: { type: "tool_used", tool: "browser_navigate", effectKey: "tool:abc" } } as EffectRecord);
  const task = (attempt: Partial<Attempt>) => ({ attempts: [{ n: 1, executor: "buzha_free", startedAt: "s", endedAt: "e", outcome: "failed", failureClass: "process", toolCalls: [], ...attempt }] }) as unknown as AgentTask;

  it("is not executed when the attempt ended on its own and the server has no successful call with its key", () => {
    expect(notExecuted(task({ toolCalls: [{ tool: "browser_navigate", ok: false } as never] }), effect())).toBe(true);
    expect(notExecuted(task({}), effect())).toBe(true);
  });

  it("stays unknown when the call succeeded, the attempt was killed, or the attempt is still unaccounted for", () => {
    expect(notExecuted(task({ toolCalls: [{ tool: "browser_navigate", ok: true, effectKey: "tool:abc" } as never] }), effect())).toBe(false);
    expect(notExecuted(task({ failureClass: "timeout" }), effect())).toBe(false);
    expect(notExecuted(task({ failureClass: "cancelled" }), effect())).toBe(false);
    expect(notExecuted(task({ endedAt: undefined }), effect())).toBe(false);
    expect(notExecuted(task({ outcome: "unknown" }), effect())).toBe(false);
    expect(notExecuted(task({}), { ...effect(), check: { type: "http", url: "https://x" } } as never)).toBe(false);
  });
});
