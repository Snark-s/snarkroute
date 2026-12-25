import { describe, expect, it } from "vitest";
import { automaticChoice, type AdvancedExecutorView, type ExecutorBlocker } from "./advancedDispatchModel";

const executor = (id: string, blocker?: ExecutorBlocker, enabled = true): AdvancedExecutorView => ({
  id, label: id, enabled, transport: "test", registered: true, connected: true, available: !blocker, blocker,
  connection: { installed: true, authenticated: true }, busy: { activeRuns: 0, limit: 1, tasks: [] },
  quota: { scope: "none", state: "ok", windows: [], exhausted: false, resetsAt: null, source: null, observedAt: null, note: "" },
  models: [{ id: "m", label: "M", efforts: ["high"], available: true }]
});
const saved = { executor: "codex_cli", model: "m", effort: "high" };

describe("«Подготовить и отправить»: who gets the order", () => {
  it("takes the available recommendation before the last choice", () => {
    expect(automaticChoice({ executor: "claude_code", model: "m", available: true }, saved, [executor("codex_cli"), executor("claude_code")]))
      .toEqual({ executor: "claude_code", model: "m", effort: undefined });
  });
  it("queues for the last choice when everyone is busy or out of quota", () => {
    for (const kind of ["busy", "quota", "limit"] as const) {
      expect(automaticChoice(undefined, saved, [executor("codex_cli", { kind, reason: "ждёт" })])).toEqual(saved);
    }
  });
  it("chooses nobody when waiting would not help", () => {
    for (const kind of ["auth", "not_connected", "disabled", "no_transport"] as const) {
      expect(automaticChoice(undefined, saved, [executor("codex_cli", { kind, reason: "нет" })])).toBeUndefined();
    }
    expect(automaticChoice(undefined, saved, [executor("codex_cli", undefined, false)])).toBeUndefined();
    expect(automaticChoice(undefined, { ...saved, model: "gone" }, [executor("codex_cli")])).toBeUndefined();
    expect(automaticChoice(undefined, undefined, [executor("codex_cli")])).toBeUndefined();
  });
  it("never picks an executor that needs a separate permission", () => {
    expect(automaticChoice({ executor: "freehand_cli", model: "m", available: true }, { executor: "freehand_cli", model: "m" }, [executor("freehand_cli")])).toBeUndefined();
  });
});
