import { describe, expect, it, vi } from "vitest";
import type { CatalogEntry } from "./catalog";
import type { RouteCandidate } from "./router";
import { preflightTaskKind, rankCatalogMatches, runWorkshopPreflight, type PreflightDeps } from "./preflight";
import type { AgentIdentity } from "./types";

const identity: AgentIdentity = { id: "mcp:chatgpt", kind: "mcp", label: "ChatGPT", policy: { id: "mcp", level: 3, allowedExecutors: [],
  maxDelegationDepth: 1, chainBudget: { tasks: 1, wallMinutes: 30, subscriptionRuns: 0 }, workspaceRoots: [], maxPriority: 50,
  canSetComputerMode: false, canUseHeavyGpu: false, dailyTaskLimit: 5 } };

const entry = (id: string, title: string, summary: string, available: boolean | null = true): CatalogEntry => ({ id, kind: "executor", title, summary,
  status: { registered: true, discovered: true, available, verified: null, checkedAt: "2026-11-20T00:00:00.000Z", source: "test" }, permitted: true,
  cost: "free", invoke: "agent_delegate_submit" });

const candidate = (executorId: string, suitable = true, available = true): RouteCandidate => ({ executorId, label: executorId, suitable,
  reasons: suitable ? ["подходит"] : ["не подходит"], tier: "free", installed: true, authenticated: true, available, model: "deepseek-v4.1-flash-free" });

const entries = [
  entry("executor:opencode_cli", "OpenCode", "Бесплатный облачный исполнитель правит код и запускает тесты"),
  entry("agent:buzha", "Бужа", "Постоянный агент: почта и Telegram")
];

function deps(overrides: Partial<PreflightDeps> = {}): PreflightDeps {
  return {
    passportVersion: () => "2026-11-20.4",
    catalog: async () => entries,
    knowledge: async () => [
      { source: "document", path: "docs/decisions/REGISTRY.md", heading: "D-01", line: 10, authority: "decision", score: 9, excerpt: "SnarkBridge — полный аналог Desktop Commander." },
      { source: "document", path: "docs/WORKSHOP-PASSPORT.md", heading: "Слои", line: 30, authority: "passport", score: 4, excerpt: "Ядро: каталог, маршрутизатор, очередь." }
    ],
    route: async () => [candidate("opencode_cli"), candidate("buzha", false)],
    now: () => Date.parse("2026-11-20T12:00:00.000Z"),
    ...overrides
  };
}

describe("workshop_preflight (the check ChatGPT and Claude run first)", () => {
  it("route mode finds existing solutions, cites the owner's decisions and only shows the route", async () => {
    const report = await runWorkshopPreflight(deps(), identity, { request: "Отредактируй код сервера и прогони тесты" });
    expect(report.status).toBe("ok");
    if (report.status !== "ok") return;
    expect(report.mode).toBe("route");
    expect(report.passportVersion).toBe("2026-11-20.4");
    expect(report.checkedAt).toBe("2026-11-20T12:00:00.000Z");
    expect(report.existing.map(match => match.id)).toEqual(["executor:opencode_cli"]);
    expect(report.existing[0].available).toBe(true);
    expect(report.ownerDecisions.map(hit => hit.heading)).toEqual(["D-01"]);
    expect(report.knowledge.map(hit => hit.heading)).toEqual(["Слои"]);
    expect(report.route[0]).toMatchObject({ executorId: "opencode_cli", suitable: true, available: true });
    expect(report.willSubmit).toBe(false);
    expect(report.next).toContain("Показать маршрут: opencode_cli");
  });

  it("autonomous mode names the real submission path but never submits by itself", async () => {
    const report = await runWorkshopPreflight(deps(), identity, { request: "Поправь код в репозитории", mode: "autonomous" });
    expect(report.status).toBe("ok");
    if (report.status !== "ok") return;
    expect(report.mode).toBe("autonomous");
    expect(report.willSubmit).toBe(false);
    expect(report.next).toContain("agent_delegate_submit");
    expect(report.next).toContain("executor=opencode_cli");
  });

  it("answers PREFLIGHT_UNAVAILABLE without a route when the passport cannot be read", async () => {
    const route = vi.fn(async () => [candidate("opencode_cli")]);
    const report = await runWorkshopPreflight(deps({ passportVersion: () => null, route }), identity, { request: "Отредактируй код сервера" });
    expect(report.status).toBe("PREFLIGHT_UNAVAILABLE");
    if (report.status !== "PREFLIGHT_UNAVAILABLE") return;
    expect(report.reason).toContain("Паспорт");
    expect(report.willSubmit).toBe(false);
    expect(report.next).toContain("автономное выполнение не начинается");
    expect("route" in report).toBe(false);
    expect(route).not.toHaveBeenCalled();
  });

  it("answers PREFLIGHT_UNAVAILABLE when the catalog fails or is empty, and does not touch the knowledge base", async () => {
    const knowledge = vi.fn(async () => []);
    const failed = await runWorkshopPreflight(deps({ catalog: async () => { throw new Error("каталог не отвечает"); }, knowledge }), identity, { request: "Проверь код" });
    expect(failed.status).toBe("PREFLIGHT_UNAVAILABLE");
    if (failed.status !== "PREFLIGHT_UNAVAILABLE") return;
    expect(failed.reason).toContain("Каталог возможностей недоступен");
    expect(knowledge).not.toHaveBeenCalled();
    const empty = await runWorkshopPreflight(deps({ catalog: async () => [] }), identity, { request: "Проверь код" });
    expect(empty.status).toBe("PREFLIGHT_UNAVAILABLE");
  });

  it("answers PREFLIGHT_UNAVAILABLE when the knowledge base or the router fails", async () => {
    const noKnowledge = await runWorkshopPreflight(deps({ knowledge: async () => { throw new Error("база знаний недоступна"); } }), identity, { request: "Проверь код" });
    expect(noKnowledge.status).toBe("PREFLIGHT_UNAVAILABLE");
    if (noKnowledge.status === "PREFLIGHT_UNAVAILABLE") expect(noKnowledge.reason).toContain("База знаний");
    const noRouter = await runWorkshopPreflight(deps({ route: async () => { throw new Error("маршрутизатор молчит"); } }), identity, { request: "Проверь код" });
    expect(noRouter.status).toBe("PREFLIGHT_UNAVAILABLE");
    if (noRouter.status === "PREFLIGHT_UNAVAILABLE") expect(noRouter.reason).toContain("Маршрутизатор");
  });

  it("ranks catalog matches by title first and ignores unrelated entries", () => {
    const matches = rankCatalogMatches(entries, "тесты кода");
    expect(matches.map(match => match.id)).toEqual(["executor:opencode_cli"]);
    expect(rankCatalogMatches(entries, "совсем другое")).toEqual([]);
  });

  it("assumes the task kind from the request's own words", () => {
    expect(preflightTaskKind("Проверь код на регрессии")).toBe("code_review");
    expect(preflightTaskKind("Поправь файл и прогони тесты")).toBe("code_edit");
    expect(preflightTaskKind("Скажи, что думаешь о названии")).toBe("text");
  });
});
