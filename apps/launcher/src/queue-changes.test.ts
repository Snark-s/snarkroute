import { expect, it } from "vitest";
import { queueChanged } from "./AgentOpsPanel";

it("reports each change of the queue once, and never the first number it sees", () => {
  expect(queueChanged("start-1#5")).toBe(false);
  expect(queueChanged("start-1#5")).toBe(false);
  expect(queueChanged("start-1#6")).toBe(true);
  expect(queueChanged("start-1#6")).toBe(false);
  // A restarted server counts from the beginning: everything on the screen may be old.
  expect(queueChanged("start-2#0")).toBe(true);
});
