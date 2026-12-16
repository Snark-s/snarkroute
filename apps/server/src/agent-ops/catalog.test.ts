import { describe, expect, it, vi } from "vitest";
import { AgentRegistry } from "./agents";
import { CapabilityCatalog, type CatalogDeps } from "./catalog";
import type { ExecutorAdapter } from "./executors";
import { QuotaLedger } from "./quota-ledger";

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
      { id: "example", title: "Example tool", summary: "test", tools: [], available: ready, cost: "local" }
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
