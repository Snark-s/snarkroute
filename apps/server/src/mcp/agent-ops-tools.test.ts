import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentOpsInstance } from "../agent-ops";
import { tokens } from "../agent-ops/knowledge";
import { createAeMcpServer } from "./server";
import { preflightScore } from "./agent-ops-tools";

describe("workshop_preflight scoring", () => {
  it("counts words shared between the request and a catalog entry's fields", () => {
    const words = [...new Set(tokens("Выбери модель для программирования через SnarkRoute"))];
    expect(preflightScore(words, "executor:codex_cli", "Codex CLI", "Локальная подписка для программирования")).toBeGreaterThan(0);
    expect(preflightScore(words, "service:ae-bridge", "After Effects bridge", "Управляет сессиями After Effects")).toBe(0);
  });

  it("ignores undefined fields and empty requests without throwing", () => {
    expect(preflightScore([], "anything")).toBe(0);
    expect(preflightScore(["codex"], undefined, "Codex CLI", undefined)).toBe(1);
  });
});

describe("workshop_preflight delivery to new conversations", () => {
  it("is announced in the server's protocol-level instructions on a brand-new MCP session, before any tool is called", { timeout: 20000 }, async () => {
    // Every ChatGPT/Claude conversation that connects to this MCP server performs its OWN
    // initialize handshake (new session = new InMemoryTransport pair + new Client here, exactly
    // like a brand-new chat with no memory of earlier ones). The MCP spec delivers `instructions`
    // during that handshake, before the client has called a single tool - so this is the actual
    // mechanism (not a doc claim) that makes a new conversation receive the preflight requirement.
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createAeMcpServer(); const client = new Client({ name: "fresh-conversation", version: "1" });
    await server.connect(serverTransport); await client.connect(clientTransport);
    const instructions = client.getInstructions();
    expect(instructions).toBeTruthy();
    expect(instructions).toContain("workshop_preflight");
    expect(instructions).toContain("PREFLIGHT_UNAVAILABLE");
    expect(instructions).toContain("rather than inventing a result");
    await client.close(); await server.close();
  });
});

describe("workshop_preflight tool (real MCP wiring, the golden button's required call)", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("returns PREFLIGHT_OK built from the live catalog, knowledge base and route preview when SnarkBridge/SnarkRoute are reachable", { timeout: 20000 }, async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createAeMcpServer(); const client = new Client({ name: "test", version: "1" });
    await server.connect(serverTransport); await client.connect(clientTransport);
    const result = await client.callTool({ name: "workshop_preflight", arguments: { query: "Проверь, работает ли preflight кнопки через SnarkBridge Desktop Commander" } });
    const body = JSON.parse((result.content as Array<{ type: string; text: string }>)[0].text);
    expect(body.status).toBe("PREFLIGHT_OK");
    expect(body.catalogCount).toBeGreaterThan(0);
    expect(Array.isArray(body.route)).toBe(true);
    expect(body.origin).toContain("agent_capabilities");
    expect(body.warning).toContain("No cost, delegation or autonomous action was performed");
    // Criterion 3 requires workshop_preflight to actually read the passport and the owner's decision
    // registry, not just docs/ in general: "SnarkBridge Desktop Commander" names D-01 verbatim in
    // both documents (docs/WORKSHOP-PASSPORT.md:16, docs/decisions/REGISTRY.md:12), so a hit from
    // each authority proves real sourcing rather than a doc-only search.
    expect(body.mandatoryDocuments).toEqual(["docs/WORKSHOP-PASSPORT.md", "docs/decisions/REGISTRY.md"]);
    expect(Array.isArray(body.knowledge)).toBe(true);
    const authorities = new Set(body.knowledge.map((hit: { authority: string }) => hit.authority));
    expect(authorities.has("passport")).toBe(true);
    expect(authorities.has("decision")).toBe(true);
    await client.close(); await server.close();
  });

  it("fails closed as PREFLIGHT_UNAVAILABLE with the real error, never a simulated PREFLIGHT_OK, when the live catalog cannot be read", { timeout: 20000 }, async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createAeMcpServer(); const client = new Client({ name: "test", version: "1" });
    await server.connect(serverTransport); await client.connect(clientTransport);
    // Prime the shared agent-ops singleton, then force its live catalog read to fail -
    // the same failure mode as SnarkBridge/SnarkRoute being unreachable from ChatGPT/Claude.
    await client.callTool({ name: "workshop_preflight", arguments: { query: "warm up" } });
    const ops = await agentOpsInstance();
    if (!ops) throw new Error("agent-ops singleton did not initialize");
    vi.spyOn(ops.catalog, "list").mockRejectedValue(new Error("forced-test-failure: SnarkBridge unreachable"));
    const result = await client.callTool({ name: "workshop_preflight", arguments: { query: "Проверь, работает ли preflight кнопки через SnarkBridge" } });
    const body = JSON.parse((result.content as Array<{ type: string; text: string }>)[0].text);
    expect(body.status).toBe("PREFLIGHT_UNAVAILABLE");
    expect(body.error).toContain("forced-test-failure");
    expect(body.next).toContain("do not invent");
    expect(body).not.toHaveProperty("capabilities");
    expect(body).not.toHaveProperty("route");
    await client.close(); await server.close();
  });
});

describe("the golden button's two real modes (route preview vs. autonomous execution), wired end to end", () => {
  it("'Сначала показать маршрут' creates no task; 'Выполнить автономно' hands the SAME query to the real Acceptor task store via agent_delegate_submit", { timeout: 20000 }, async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createAeMcpServer(); const client = new Client({ name: "golden-button-wiring-test", version: "1" });
    await server.connect(serverTransport); await client.connect(clientTransport);
    const ops = await agentOpsInstance();
    if (!ops) throw new Error("agent-ops singleton did not initialize");
    const before = ops.tasks.list({ limit: 10000 }).length;
    const query = `workshop_preflight golden-button wiring test ${randomUUID()}`;

    // Mode 2, "Сначала показать маршрут": workshop_preflight alone already carries a real route
    // preview (asserted above); it must not touch the task store.
    const preflight = await client.callTool({ name: "workshop_preflight", arguments: { query } });
    const preflightBody = JSON.parse((preflight.content as Array<{ type: string; text: string }>)[0].text);
    expect(preflightBody.status).toBe("PREFLIGHT_OK");
    expect(ops.tasks.list({ limit: 10000 }).length).toBe(before);

    // Mode 1, "Выполнить автономно": only after PREFLIGHT_OK, the SAME query goes to the real
    // execution system through the real agent_delegate_submit MCP tool (ops.tasks.submit), not a
    // stub. allowedExecutors names a nonexistent executor so the real dispatcher tick this submit
    // triggers finds nothing suitable and leaves the task waiting - proving real task creation
    // without letting the test actually spawn a local_route/codex_cli/claude_code run.
    const submit = await client.callTool({ name: "agent_delegate_submit", arguments: {
      goal: query,
      criteria: [{ id: "wiring", description: "This is a wiring test, not real work; verified by the test itself.", review: "unverifiable", unverifiableReason: "test fixture, cancelled immediately" }],
      allowedExecutors: ["no-such-executor-safe-test-fixture"]
    } });
    const submitBody = JSON.parse((submit.content as Array<{ type: string; text: string }>)[0].text);
    expect(submitBody.taskId).toMatch(/^t-\d{8}-[0-9a-f]{8}$/);
    const created = ops.tasks.get(submitBody.taskId);
    expect(created).toBeTruthy();
    expect(created!.spec.goal).toBe(query);
    expect(created!.agentId).toBe("mcp:golden-button-wiring-test");
    expect(ops.tasks.list({ limit: 10000 }).length).toBe(before + 1);

    await ops.tasks.cancel(submitBody.taskId, ops.registry.mcpClient("golden-button-wiring-test"), "Очистка после теста проводки.");
    await client.close(); await server.close();
  });
});
