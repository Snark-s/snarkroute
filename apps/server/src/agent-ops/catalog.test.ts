import { describe, expect, it, vi } from "vitest";
import { AgentRegistry } from "./agents";
import { CapabilityCatalog, type CatalogDeps } from "./catalog";
import type { ExecutorAdapter } from "./executors";
import { QuotaLedger } from "./quota-ledger";
import { catalogUsage, executorSpend } from "./catalog-usage";
import type { AgentTask } from "./types";
import { defaultToolGroups } from ".";

function fixture() {
  const registry = new AgentRegistry([]);
  const adapter: ExecutorAdapter = {
    id: "codex_cli", label: "Codex",
    profile: { kinds: ["code_edit"], editsFiles: true, shell: true, maxContextTokens: 4096, quality: "normal", pause: "none", costTier: "subscription", order: 1 },
    probe: async () => ({ installed: true, authenticated: true, checkedAt: "2026-12-12T00:00:00.000Z", source: "test" }),
    resourceRequest: () => ({ class: "light" }), run: async () => ({ ok: true, message: "done" })
  };
  const ready = vi.fn(async () => true);
  const models = vi.fn<[], ReturnType<CatalogDeps["models"]>>().mockResolvedValue([]);
  const runtimes = vi.fn<[], ReturnType<CatalogDeps["runtimes"]>>().mockResolvedValue([]);
  const agents = vi.fn<[], ReturnType<CatalogDeps["agents"]>>().mockResolvedValue([]);
  const catalog = new CapabilityCatalog({
    adapters: [adapter], probes: () => new Map(), profiles: () => [], ledger: new QuotaLedger(),
    models, runtimes, agents, toolGroups: [
      { id: "example", title: "Example tool", summary: "test", tools: [], available: ready, cost: "local", resources: "процессор", installed: "same" }
    ]
  });
  return { catalog, owner: registry.owner(), anonymous: registry.anonymous(), models, runtimes, agents, ready };
}

describe("CapabilityCatalog reads", () => {
  it("builds only the requested kind and resolves detail by kind", async () => {
    const { catalog, owner, models, runtimes, agents, ready } = fixture();
    expect(await catalog.list(owner, { kind: "executor" })).toMatchObject([{ id: "executor:codex_cli", permitted: true }]);
    expect(await catalog.detail(owner, "tools:example")).toMatchObject({ id: "tools:example", status: { available: true } });

    expect(ready).toHaveBeenCalledOnce();
    expect(models).not.toHaveBeenCalled();
    expect(runtimes).not.toHaveBeenCalled();
    expect(agents).not.toHaveBeenCalled();
  });

  it("starts independent probes together and shares them across callers without sharing permissions", async () => {
    const { catalog, owner, anonymous, models, runtimes, agents, ready } = fixture();
    let finishModels!: () => void;
    models.mockImplementation(() => new Promise(resolve => { finishModels = () => resolve([]); }));

    const ownerList = catalog.list(owner);
    const anonymousList = catalog.list(anonymous);
    await vi.waitFor(() => {
      expect(models).toHaveBeenCalledOnce();
      expect(runtimes).toHaveBeenCalledOnce();
      expect(agents).toHaveBeenCalledOnce();
      expect(ready).toHaveBeenCalledOnce();
    });
    finishModels();
    expect((await ownerList).find(item => item.id === "executor:codex_cli")?.permitted).toBe(true);
    expect((await anonymousList).find(item => item.id === "executor:codex_cli")?.permitted).toBe(false);
  });

  it("re-reads the exposure-filtered model projection after the prior read completes", async () => {
    const { catalog, anonymous, models } = fixture();
    models.mockResolvedValueOnce([{ type: "text", label: "Текст", models: [] }]).mockResolvedValue([]);
    expect(await catalog.detail(anonymous, "models:text")).toMatchObject({ id: "models:text", details: { models: [] } });
    expect(models).toHaveBeenCalledOnce();
    expect(await catalog.list(anonymous, { kind: "model_group" })).toEqual([]);
    expect(models).toHaveBeenCalledTimes(2);
  });
});

describe("what a record says about itself", () => {
  const call = (at: string, more = {}) => ({ at, provider: "p", model: "m", ok: true, tier: "free" as const, ...more });

  it("registers every tool group under its own id with its needs and its place", () => {
    const groups = defaultToolGroups();
    expect(new Set(groups.map(group => group.id)).size).toBe(groups.length);
    expect(groups.filter(group => !group.resources.trim()).map(group => group.id)).toEqual([]);
    // Nothing in the catalog is, or needs, ComfyUI.
    expect(JSON.stringify(groups)).not.toMatch(/comfy/i);
  });

  it("shows a newly registered tool as a full record without a change anywhere else", async () => {
    const { catalog, owner } = fixture();
    expect((await catalog.list(owner, { kind: "tool_group" }))[0]).toMatchObject({ id: "tools:example", title: "Example tool", place: "local", installed: true, resources: "процессор", status: { available: true } });
  });

  it("separates the installed from the running and leaves the unknown unknown", async () => {
    const { catalog, owner, runtimes } = fixture();
    const runtime = (id: string, online: boolean, installed: boolean | null) => ({ id, label: id, online, installed, demand: "heavy", state: online ? "ready" : "stopped", recommendedFreeVramMiB: 10_240 });
    runtimes.mockResolvedValue([runtime("stopped", false, true), runtime("gone", false, false), runtime("wsl", false, null), runtime("live", true, null)]);
    const seen = Object.fromEntries((await catalog.list(owner, { kind: "service" })).map(entry => [entry.id, [entry.installed, entry.status.discovered, entry.status.available]]));
    expect(seen).toEqual({ "service:stopped": [true, true, false], "service:gone": [false, false, false], "service:wsl": [null, null, false], "service:live": [true, true, true] });
    expect((await catalog.list(owner, { kind: "service" }))[0].resources).toBe("тяжёлая работа на видеокарте, заявлено 10 ГБ видеопамяти, замеров ещё нет");
  });

  it("finds a model for background removal the day it is registered, by the model's own name", async () => {
    const { catalog, owner, models } = fixture();
    const model = (name: string, local = false) => ({ id: name, provider: "p", providerModelId: name, name, local, available: true });
    models.mockResolvedValue([{ type: "image", label: "Изображения", models: [model("Seedream 5.5"), model("BiRefNet Background Removal", true), model("Seedream 4.0 Edit")] }]);
    const [entry] = await catalog.list(owner, { kind: "model_group" });
    expect(entry.purposes).toEqual([{ purpose: "удаление фона", models: ["BiRefNet Background Removal"] }, { purpose: "редактирование изображений по описанию", models: ["Seedream 4.0 Edit"] }]);
    expect(entry).toMatchObject({ place: "both", installed: true });
  });

  it("counts only recorded work as a use, and an unreported price as unknown", () => {
    const task = { agentId: "app:buzha", createdAt: "2026-12-01T00:00:00Z", attempts: [
      { n: 1, executor: "codex_cli", startedAt: "2026-12-02T00:00:00Z", modelCalls: [call("2026-12-02T00:01:00Z", { tier: "paid", costUsd: 0.2 }), call("2026-12-02T00:02:00Z", { tier: "paid" }), call("2026-12-02T00:03:00Z")],
        toolCalls: [{ id: "a", attempt: 1, at: "2026-12-02T00:04:00Z", tool: "web_read", arguments: {}, ok: true, result: "" }, { id: "b", attempt: 1, at: "2026-12-02T00:05:00Z", tool: "unknown_tool", arguments: {}, ok: true, result: "" }] },
      { n: 2, executor: "codex_cli", startedAt: "2026-12-03T00:00:00Z", resourceWait: true },
    ] } as unknown as AgentTask;
    const used = catalogUsage([task], [{ id: "snarkbrowser", tools: ["web_read"] }], [{ key: "flux3|m", samples: 4, lastObservedAt: "2026-12-04T00:00:00Z" } as never]);
    expect(Object.fromEntries(used)).toEqual({
      "agent:buzha": { at: "2026-12-01T00:00:00Z", uses: 1 }, "executor:codex_cli": { at: "2026-12-02T00:00:00Z", uses: 1 },
      "tools:snarkbrowser": { at: "2026-12-02T00:04:00Z", uses: 1 }, "models:text": { at: "2026-12-02T00:03:00Z", uses: 3 }, "service:flux3": { at: "2026-12-04T00:00:00Z", uses: 4 },
    });
    expect(executorSpend([task], "codex_cli")).toEqual({ calls: 3, paidCalls: 2, usd: 0.2, unpriced: 1 });
  });
});
