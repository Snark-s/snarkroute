import { describe, expect, it } from "vitest";
import { createSingleFlight } from "./singleFlight";

describe("createSingleFlight", () => {
  it("starts the same key once while it is running, and again after it ends", async () => {
    const once = createSingleFlight();
    let starts = 0;
    let finish = () => {};
    const work = () => new Promise<void>((resolve) => { starts += 1; finish = resolve; });

    const first = once("node", work);
    await expect(once("node", work)).resolves.toBeUndefined();
    expect(starts).toBe(1);
    finish();
    await first;

    const again = once("node", work);
    expect(starts).toBe(2);
    finish();
    await again;
  });

  it("lets different keys run together and frees a key after a failure", async () => {
    const once = createSingleFlight();
    await expect(once("a", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(Promise.all([once("a", async () => 1), once("b", async () => 2)])).resolves.toEqual([1, 2]);
  });
});
