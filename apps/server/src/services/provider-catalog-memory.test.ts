import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "provider-models-")); vi.stubEnv("SNARKROUTE_SERVER_DATA_DIR", dir); vi.resetModules(); });
afterEach(async () => { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });
const load = () => import("./provider-catalog-memory");
const source = { id: "polza-image", label: "Polza, изображения", types: ["image"] };

describe("a provider that stops answering", () => {
  it("keeps its last good list, says so, and forgets the trouble at the first good answer", async () => {
    const { rememberedProviderModels, catalogSourceIssues, catalogIssueText } = await load();
    expect(await rememberedProviderModels(source, async () => [{ id: "a" }, { id: "b" }], 1000)).toHaveLength(2);
    expect(catalogSourceIssues()).toEqual([]);
    expect(await rememberedProviderModels(source, async () => { throw new Error("HTTP 502"); }, 1000)).toEqual([{ id: "a" }, { id: "b" }]);
    expect(catalogSourceIssues()).toMatchObject([{ id: "polza-image", error: "HTTP 502", models: 2 }]);
    expect(catalogIssueText(catalogSourceIssues()[0])).toMatch(/^Polza, изображения: HTTP 502\. Показан его прежний список от .+ МСК, моделей 2\.$/);
    // An empty answer after a full one is a fault of the provider, not the end of its models.
    expect(await rememberedProviderModels(source, async () => [], 1000)).toHaveLength(2);
    expect(await rememberedProviderModels(source, async () => [{ id: "c" }], 1000)).toEqual([{ id: "c" }]);
    expect(catalogSourceIssues()).toEqual([]);
  });

  it("answers from the disk after a restart, and never invents a list", async () => {
    await (await load()).rememberedProviderModels(source, async () => [{ id: "a" }], 1000);
    expect(await readdir(join(dir, "cache", "provider-models"))).toEqual(["polza-image.json"]);
    vi.resetModules();
    const { rememberedProviderModels, catalogSourceIssues, catalogIssueText } = await load();
    const silent = () => new Promise<never>(() => undefined);
    expect(await rememberedProviderModels(source, silent, 20)).toEqual([{ id: "a" }]);
    expect(await rememberedProviderModels({ id: "segmind", label: "Segmind", types: ["image"] }, silent, 20)).toEqual([]);
    expect(catalogIssueText(catalogSourceIssues()[1])).toContain("Его моделей в каталоге сейчас нет.");
    // A week is the limit: older news is no longer a list of what exists.
    vi.resetModules();
    expect(await (await load()).rememberedProviderModels(source, silent, 20, () => Date.now() + 8 * 86_400_000)).toEqual([]);
  });

  it("asks a slow provider once and takes its late answer", async () => {
    const { rememberedProviderModels, catalogSourceIssues } = await load();
    let finish!: (models: Array<{ id: string }>) => void;
    const slow = vi.fn(() => new Promise<Array<{ id: string }>>(resolve => { finish = resolve; }));
    expect(await Promise.all([rememberedProviderModels(source, slow, 20), rememberedProviderModels(source, slow, 20)])).toEqual([[], []]);
    expect(slow).toHaveBeenCalledOnce();
    expect(catalogSourceIssues()).toHaveLength(1);
    finish([{ id: "late" }]);
    await vi.waitFor(() => expect(catalogSourceIssues()).toEqual([]));
    expect(await rememberedProviderModels(source, async () => { throw new Error("down"); }, 1000)).toEqual([{ id: "late" }]);
  });
});
