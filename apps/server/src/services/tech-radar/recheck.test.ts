import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDefaultRadarModelInvoker } from "../radar";
import { ledgerRadarGate, TechRadarService } from "./service";

afterEach(() => { vi.unstubAllEnvs(); });

it("looks again after half an hour instead of sleeping until the announced reset", async () => {
  const directory = await mkdtemp(join(tmpdir(), "radar-recheck-"));
  let now = Date.parse("2026-12-24T20:00:00.000Z"), open = false;
  const service = new TechRadarService({ directory, now: () => new Date(now), gate: async () => open ? {} : { wait: { reason: "quota", until: now + 5 * 86_400_000 } } });
  try {
    await service.startReview();
    await vi.waitFor(async () => expect((await service.catalog()).review?.waiting?.reason).toBe("quota"));
    open = true; now += 31 * 60_000;
    await service.startReview();
    await vi.waitFor(async () => expect((await service.catalog()).review?.status).toBe("completed"));
  } finally { service.close(); await rm(directory, { recursive: true, force: true }); }
});

it("runs the free Gemini choice without a subscription and waits without its key", async () => {
  const choice = { provider: "gemini-free" as const, model: "gemini-helium", updatedAt: "2026-12-24T00:00:00.000Z" };
  vi.stubEnv("GEMINI_FREE_API_KEY", "test-key");
  expect(await ledgerRadarGate(choice)).toEqual({ provider: "gemini-free" });
  vi.stubEnv("GEMINI_FREE_API_KEY", "");
  expect((await ledgerRadarGate(choice)).wait?.reason).toContain("ключа");
  const geminiFree = vi.fn(async () => ({ text: "{}", output: {}, model: "gemini-helium" }));
  const result = await createDefaultRadarModelInvoker({ geminiFree })({ provider: "gemini-free", model: "gemini-helium", systemPrompt: "s", prompt: "p", readOnlyJson: true, outputSchema: { type: "object" } });
  expect(result).toMatchObject({ text: "{}", model: "gemini-helium" });
  expect(geminiFree).toHaveBeenCalledWith(expect.objectContaining({ model: "gemini-helium", systemPrompt: expect.stringContaining("object") }));
  geminiFree.mockClear();
  geminiFree.mockRejectedValueOnce(new Error("429"));
  await createDefaultRadarModelInvoker({ geminiFree })({ provider: "gemini-free", model: "claude-code-cli", systemPrompt: "s", prompt: "p", readOnlyJson: true });
  expect((geminiFree.mock.calls as unknown as Array<[{ model: string }]>).map(call => call[0].model)).toEqual(["gemini-helium", "gemini-4-hydrogen"]);
});
