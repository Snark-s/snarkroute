import { describe, expect, it } from "vitest";
import { FreeModelHealth } from "./free-model-health";

// 20.11.2026: goal step 14 tried Gemma (429 upstream) and ERNIE (no text) in every one of its four attempts.
describe("free model health", () => {
  const m = (id: string) => ({ provider: "openrouter", providerModelId: id });

  it("cools a failing model down with growing pauses and puts it last; a success clears it", () => {
    let now = 0;
    const health = new FreeModelHealth(() => now);
    health.failure(m("gemma"), "429");
    expect(health.cooling(m("gemma"))).toBe(true);
    expect(health.order([m("gemma"), m("ernie"), m("dots")]).map(x => x.providerModelId)).toEqual(["ernie", "dots", "gemma"]);
    now = 10 * 60_000 + 1;
    expect(health.cooling(m("gemma"))).toBe(false);
    health.failure(m("gemma"), "429 again");
    now += 29 * 60_000;
    expect(health.cooling(m("gemma"))).toBe(true);
    health.success(m("gemma"));
    expect(health.cooling(m("gemma"))).toBe(false);
  });

  it("puts a model proven by an accepted task first, unless it is cooling; readyAt names the first one back", async () => {
    let now = 0, saved: unknown;
    const health = new FreeModelHealth(() => now);
    health.configure({ persist: async state => { saved = state; } });
    await health.prove(m("dots"), "t-1");
    expect(saved).toMatchObject({ proven: [{ model: "openrouter/dots", taskId: "t-1" }] });
    expect(health.order([m("gemma"), m("dots")]).map(x => x.providerModelId)).toEqual(["dots", "gemma"]);
    health.failure(m("dots"), "no text");
    expect(health.order([m("gemma"), m("dots")]).map(x => x.providerModelId)).toEqual(["gemma", "dots"]);
    expect(health.readyAt([m("gemma"), m("dots")])).toBeUndefined();
    health.failure(m("gemma"), "429");
    expect(health.readyAt([m("gemma"), m("dots")])).toBe(new Date(10 * 60_000).toISOString());
    // A restart keeps the proof and forgets the cooling.
    const restarted = new FreeModelHealth(() => now);
    restarted.configure({ proven: (saved as { proven: Array<{ model: string; taskId: string; at: string }> }).proven });
    expect(restarted.proven(m("dots"))).toBe(true);
    expect(restarted.cooling(m("dots"))).toBe(false);
  });
});
