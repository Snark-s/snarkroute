import { describe, expect, it } from "vitest";
import { modelSelectionShadow, rankExecutors, routingPreference } from "./router";
import type { ExecutorAdapter, ExecutorProbe } from "./executors";
import type { AgentPolicy, TaskSpec } from "./types";

const adapter = (id: string, local = false, verifiedOnly = false): ExecutorAdapter => ({ id, label: id,
  profile: { kinds: ["text", "analysis", "code_edit"], editsFiles: true, shell: true, quality: local ? "normal" : "high", maxContextTokens: 32768, pause: "stage_boundary", costTier: local ? "local" : "subscription", order: local ? 0 : 1, ...(verifiedOnly ? { permissionBase: "local_route", explicitOnly: true, automaticAfterVerification: true } : {}) },
  probe: async () => ({} as ExecutorProbe), resourceRequest: () => ({ class: local ? "heavy" : "light", cpuSlots: 1 }), run: async () => ({ ok: true, message: "test" }) });
const policy = { allowedExecutors: ["local_route", "codex_cli", "claude_code"] } as AgentPolicy;
const adapters = [adapter("codex_cli"), adapter("claude_code"), adapter("jabberwock", true, true)];
const spec: TaskSpec = { goal: "Исправить небольшую функцию и проверить её тестом", workspace: "workspace", requirements: { kind: "code_edit", quality: "normal" } };
const probes = new Map(adapters.map(a => [a.id, { installed: true, authenticated: true, source: "test", checkedAt: "now", workspaceVerified: true, model: a.id === "jabberwock" ? "local-model" : undefined }]));
const rank = (preference: "local" | "subscription", unavailable: string[] = [], overrides: Partial<TaskSpec> = {}) => rankExecutors({ adapters, probes, policy, spec: { ...spec, ...overrides }, preference, availability: id => ({ usable: !unavailable.includes(id), reason: unavailable.includes(id) ? "owner policy" : undefined }) });

describe("unified local/subscription routing", () => {
  it("prefers subscriptions by day and verified local agents in configured free windows", () => {
    expect(rank("subscription")[0].executorId).toBe("codex_cli"); expect(rank("local")[0].executorId).toBe("jabberwock");
  });
  it("falls back locally when both subscriptions are unavailable and explains each refusal", () => {
    const candidates = rank("subscription", ["codex_cli", "claude_code"]);
    expect(candidates[0]).toMatchObject({ executorId: "jabberwock", suitable: true, available: true, model: "local-model" });
    expect(candidates.find(c => c.executorId === "codex_cli")?.availabilityReason).toBe("owner policy");
  });
  it("does not promote an unverified tool shell or lower an explicit high-quality requirement", () => {
    const unverified = new Map(probes); unverified.set("jabberwock", { ...probes.get("jabberwock")!, workspaceVerified: false });
    expect(rankExecutors({ adapters, probes: unverified, policy, spec }).find(c => c.executorId === "jabberwock")?.suitable).toBe(false);
    expect(rank("local", [], { requirements: { kind: "code_edit", quality: "high" } }).find(c => c.executorId === "jabberwock")?.suitable).toBe(false);
  });
  it("uses subscriptions if the preferred local executor is unavailable instead of waiting forever", () => expect(rank("local", ["jabberwock"])[0].executorId).toBe("codex_cli"));
  it("takes the local window from the owner's schedule, with no fixed hours", () => {
    const schedule = [{ id: "night", days: [1], from: "22:15", to: "06:45", mode: "free" as const }];
    expect(routingPreference(schedule, true, new Date("2026-11-09T20:00:00Z"))).toBe("local");
    expect(routingPreference(schedule, true, new Date("2026-11-09T10:00:00Z"))).toBe("subscription");
    expect(routingPreference(schedule, false, new Date("2026-11-09T20:00:00Z"))).toBe("subscription");
  });
  it("builds a non-intervening model-selection observation for the existing task journal", () => {
    const candidates = rank("subscription", ["codex_cli"]);
    // The queue may skip a recommendation for an attempt-specific exclusion;
    // shadow recording compares the choices but never replaces the actual one.
    const actual = candidates.find(candidate => candidate.executorId === "jabberwock")!;
    expect(modelSelectionShadow(spec, candidates, actual)).toMatchObject({
      taskKind: "code_edit",
      recommended: { executorId: "claude_code", tier: "subscription" },
      actual: { executorId: "jabberwock", model: "local-model", tier: "local" },
      matched: false,
      candidates: expect.arrayContaining([{ executorId: "jabberwock", model: "local-model", tier: "local", suitable: true, available: true }])
    });
  });
});
