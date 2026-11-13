import { describe, expect, it } from "vitest";
import { consecutiveTechnicalFailures } from "./tasks";

// 13.11.2026: t-20261112-390d786a had 8 productive rework rounds; one silent Claude Code exit (code 1) closed it as failed.
describe("only technical failures in a row limit the retries", () => {
  it("productive attempts before a crash do not count", () => {
    const reworks = Array.from({ length: 8 }, () => ({ outcome: "succeeded" }));
    expect(consecutiveTechnicalFailures([...reworks, { outcome: "failed", failureClass: "process" }])).toBe(1);
  });
  it("crashes, timeouts and network errors in a row are counted until something else", () => {
    expect(consecutiveTechnicalFailures([{ outcome: "failed", failureClass: "process" }, { outcome: "succeeded" },
      { outcome: "failed", failureClass: "timeout" }, { outcome: "failed", failureClass: "network" }, { outcome: "failed", failureClass: "process" }])).toBe(3);
  });
  it("a quota wait in between breaks the run", () => {
    expect(consecutiveTechnicalFailures([{ outcome: "failed", failureClass: "process" }, { outcome: "failed", failureClass: "quota_exhausted" }, { outcome: "failed", failureClass: "process" }])).toBe(1);
  });
});
