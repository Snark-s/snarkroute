import { describe, expect, it } from "vitest";
import {
  moveTodayBlock,
  readTodayLayout,
  todayBlockIds,
  visibleTodayBlocks,
} from "./todayLayout";

describe("Today layout preferences", () => {
  it("preserves hidden and pinned preferences across serialization", () => {
    const preferences = readTodayLayout(JSON.stringify([
      { id: "compose", hidden: true },
      { id: "results", pinned: true },
      { id: "attention" },
      { id: "active" },
    ]));

    expect(visibleTodayBlocks(preferences).map(block => block.id)).toEqual(["results", "attention", "active", "shortcuts"]);
    expect(readTodayLayout(JSON.stringify(preferences))).toEqual(preferences);
  });

  it("drops old, malformed, and duplicate entries and keeps newly added blocks visible", () => {
    const preferences = readTodayLayout(JSON.stringify([
      null,
      { id: "legacy", hidden: true },
      { id: "results", pinned: "yes", hidden: 1 },
      { id: "results", hidden: true },
    ]));

    expect(preferences.map(block => block.id)).toEqual(["results", "compose", "attention", "active", "shortcuts"]);
    expect(preferences[0]).toEqual({ id: "results", pinned: false, hidden: false });
    expect(readTodayLayout("{").map(block => block.id)).toEqual(todayBlockIds);
    expect(readTodayLayout('{"results":true}').map(block => block.id)).toEqual(todayBlockIds);
  });

  it("moves a visible block only within its pin group and preserves hidden entries", () => {
    const preferences = readTodayLayout(JSON.stringify([
      { id: "compose" },
      { id: "attention", hidden: true },
      { id: "active" },
      { id: "results", pinned: true },
    ]));

    expect(moveTodayBlock(preferences, "results", 1)).toBe(preferences);
    expect(moveTodayBlock(preferences, "attention", 1)).toBe(preferences);
    expect(moveTodayBlock(preferences, "compose", -1)).toBe(preferences);
    const moved = moveTodayBlock(preferences, "active", -1);
    expect(moved.map(block => block.id)).toEqual(["active", "attention", "compose", "results", "shortcuts"]);
    expect(visibleTodayBlocks(moved).map(block => block.id)).toEqual(["results", "active", "compose", "shortcuts"]);
  });

  it("changes the order of pinned blocks without changing the remaining order", () => {
    const preferences = readTodayLayout(JSON.stringify([
      { id: "compose", pinned: true },
      { id: "attention" },
      { id: "active" },
      { id: "results", pinned: true },
    ]));

    const moved = moveTodayBlock(preferences, "results", -1);
    expect(visibleTodayBlocks(moved).map(block => block.id)).toEqual(["results", "compose", "attention", "active", "shortcuts"]);
  });
});
