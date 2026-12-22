import { describe, expect, it } from "vitest";
import { frequentApps, parseShortcuts, withApp, withProject } from "./shortcuts";

describe("quick access", () => {
  it("survives damaged state and drops records without a name", () => {
    expect(parseShortcuts("{oops")).toEqual({ projects: [], tools: [], apps: [] });
    expect(parseShortcuts(JSON.stringify({ projects: [{ id: "a" }, { id: "b", title: "Б" }], apps: "нет" }))).toEqual({ projects: [{ id: "b", title: "Б" }], tools: [], apps: [] });
  });
  it("keeps the latest project first without duplicates", () => {
    const state = ["a", "b", "a"].reduce((current, id) => withProject(current, { id, title: id }), parseShortcuts(null));
    expect(state.projects.map(item => item.id)).toEqual(["a", "b"]);
  });
  it("orders applications by real openings", () => {
    let state = parseShortcuts(null);
    for (const [id, at] of [["canvas", 1], ["boojum", 2], ["canvas", 3], ["radar", 4]] as const) state = withApp(state, { id, title: id }, at);
    expect(frequentApps(state).map(item => `${item.id}:${item.count}`)).toEqual(["canvas:2", "radar:1", "boojum:1"]);
  });
});
