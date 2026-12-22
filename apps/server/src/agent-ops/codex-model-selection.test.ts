import { describe, expect, it } from "vitest";
import { selectAutomaticModel, type AdvancedModel } from "./advanced-executors";

const model = (id: string, available = true): AdvancedModel => ({ id, label: id, efforts: [], available });

describe("automatic Codex model selection", () => {
  it("uses live Luna for normal automatic work", () => {
    expect(selectAutomaticModel([model("gpt-5.6-sol"), model("gpt-5.6-luna"), model("gpt-reserve")], "normal")?.id).toBe("gpt-5.6-luna");
  });

  it("uses the strongest suitable live model for high work and ignores reserve/review entries", () => {
    expect(selectAutomaticModel([model("gpt-5.6-luna"), model("gpt-5.6-terra"), model("codex-auto-review"), model("gpt-reserve")], "strong")?.id).toBe("gpt-5.6-terra");
  });

  it("falls back to another available model when the preferred family is closed", () => {
    expect(selectAutomaticModel([model("gpt-5.6-luna", false), model("gpt-5.6-terra")], "normal")?.id).toBe("gpt-5.6-terra");
    expect(selectAutomaticModel([model("gpt-5.6-luna", false)], "strong")).toBeUndefined();
  });
});
