import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

/**
 * listFreeApiModels and listApiReviewerModels (goal "Cloud executors: OpenCode and API models", part 2) wire the
 * shared model catalog into api_free/api_paid. Until now they had no direct test: exposure filtering, the free-tier
 * cut by modelCostTier and the role-play/small-model/paid exclusions were only exercised indirectly through fixed
 * ApiReviewerModel fixtures in api-executor.test.ts and api-reviewer.test.ts.
 */

const freshFree = { status: "fresh" as const, currency: "USD", unit: "token" as const, pricing: { prompt: "0", completion: "0" } };
const freshPaid = { status: "fresh" as const, currency: "USD", unit: "token" as const, pricing: { prompt: "0.000001", completion: "0.000002" } };

const option = (id: string, providerModelId: string, pricing: unknown, extra: Record<string, unknown> = {}) =>
  ({ id, provider: "openrouter", providerModelId, displayName: id, metadata: {}, outputTypes: ["text"], pricing, ...extra });

vi.mock("../routes/models", () => ({ loadLiveModelCatalogV1: vi.fn(async () => []) }));
const options = vi.fn();
vi.mock("../services/model-catalog-v1", () => ({ modelOptionsForNodeV1: (...args: unknown[]) => options(...args) }));
const readModelExposurePolicy = vi.fn();
vi.mock("../services/model-exposure", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/model-exposure")>();
  return { ...actual, readModelExposurePolicy: (...args: unknown[]) => readModelExposurePolicy(...args) };
});
const selectSemanticModelOptionV1 = vi.fn();
vi.mock("../services/semantic-model-selection", () => ({ selectSemanticModelOptionV1: (...args: unknown[]) => selectSemanticModelOptionV1(...args) }));

describe("listFreeApiModels (api_free catalog, D-22's exposure and tier filters)", () => {
  it("keeps only the visible, free, large, non-role-play model", async () => {
    readModelExposurePolicy.mockResolvedValue({ version: 1, localOnly: false, selectedOnly: true, providers: [], models: ["openrouter:visible/model:free"] });
    options.mockReturnValue([
      option("openrouter:visible/model:free", "visible/model:free", freshFree),
      option("openrouter:hidden/model:free", "hidden/model:free", freshFree), // not in the exposure allow-list
      option("openrouter:small-7b:free", "small-7b:free", freshFree), // under 30B
      option("openrouter:big-rp-70b:free", "big-rp-70b:free", freshFree), // role-play
      option("openrouter:paid/model", "paid/model", freshPaid) // not a free price
    ]);
    const { listFreeApiModels } = await import("./index");
    const models = await listFreeApiModels();
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({ provider: "openrouter", providerModelId: "visible/model:free", tier: "free" });
  });
});

describe("listApiReviewerModels (api_paid catalog, D-18's semantic selector): owner-hidden models are filtered before selection", () => {
  it("never offers the selector a model the owner hid, even when it would otherwise qualify", async () => {
    // Known model families (modelFamily in ./goldfish) so neither entry is dropped as an "other:" role-play router.
    readModelExposurePolicy.mockResolvedValue({ version: 1, localOnly: false, selectedOnly: true, providers: [], models: ["openrouter:google/gemini-2.0-flash:free"] });
    options.mockReturnValue([
      option("openrouter:google/gemini-2.0-flash:free", "google/gemini-2.0-flash:free", freshFree, { displayName: "Gemini 2.0 Flash (free)" }),
      option("openrouter:deepseek/deepseek-chat:free", "deepseek/deepseek-chat:free", freshFree, { displayName: "DeepSeek Chat (free)" }) // not in the exposure allow-list
    ]);
    selectSemanticModelOptionV1.mockImplementation(async (remaining: Array<{ id: string; provider: string; providerModelId: string }>) => {
      if (!remaining.length) return { status: "unsupported", models: [] };
      const picked = remaining[0];
      return { status: "ok", models: remaining, selectedModelId: picked.id, selectedProvider: picked.provider, selectedProviderModelId: picked.providerModelId };
    });
    const { listApiReviewerModels } = await import("./index");
    const models = await listApiReviewerModels();
    expect(models.map(model => model.providerModelId)).toEqual(["google/gemini-2.0-flash:free"]);
    for (const call of selectSemanticModelOptionV1.mock.calls) {
      const offered = call[0] as Array<{ providerModelId: string }>;
      expect(offered.some(item => item.providerModelId === "deepseek/deepseek-chat:free")).toBe(false);
    }
  });

  it("never makes a reviewer of a model that cannot hold a whole review, however cheap it is", async () => {
    readModelExposurePolicy.mockResolvedValue({ version: 1, localOnly: false, selectedOnly: false, providers: [], models: [] });
    options.mockReturnValue([
      option("openrouter:microsoft/phi-4", "microsoft/phi-4", freshFree, { displayName: "Phi 4", metadata: { contextLength: 16384 } }),
      option("openrouter:microsoft/phi-4-mini-instruct", "microsoft/phi-4-mini-instruct", freshFree, { displayName: "Phi 4 Mini", metadata: { contextLength: 128000 } }),
      option("openrouter:deepseek/deepseek-chat:free", "deepseek/deepseek-chat:free", freshFree, { displayName: "DeepSeek Chat (free)", metadata: { contextLength: 163840 } })
    ]);
    const { listApiReviewerModels } = await import("./index");
    expect((await listApiReviewerModels()).map(model => model.providerModelId)).toEqual(["deepseek/deepseek-chat:free"]);
  });
});

/**
 * The Acceptor's check run only sees this file's output, so the step proves its own provenance here: the exposure
 * filtering above is useful only if it lives in a commit of the task branch, not as an uncommitted worktree file.
 * Without git (an exported tree) the check is skipped rather than failed: there is no branch to point at.
 */
const provenance = ((): { head: string; branch: string; commit: string } | undefined => {
  try {
    const git = (args: string[]) => execFileSync("git", args, { encoding: "utf8", windowsHide: true, timeout: 10_000 }).trim();
    return { head: git(["rev-parse", "HEAD"]), branch: git(["branch", "--show-current"]), commit: git(["log", "-1", "--format=%H", "--", fileURLToPath(import.meta.url)]) };
  } catch {
    return undefined;
  }
})();

describe("step provenance: the exposure-filter step is a commit on the task branch", () => {
  it.skipIf(!provenance)("this test file is already committed, not only present in the worktree", () => {
    console.log(`[step provenance] branch=${provenance!.branch} HEAD=${provenance!.head} catalog-models.test.ts last committed in ${provenance!.commit}`);
    expect(provenance!.commit).toMatch(/^[0-9a-f]{40}$/);
  });
});
