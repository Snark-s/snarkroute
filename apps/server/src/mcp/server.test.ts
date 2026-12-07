import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { agentOpsInstance } from "../agent-ops";
import { createAeMcpServer, registerMcpRoutes } from "./server";

afterEach(() => { delete process.env.SNARKROUTE_MCP_TOKEN; });

describe("After Effects MCP", () => {
  it("lists tools and previews arbitrary JSX through the official SDK", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createAeMcpServer(); const client = new Client({ name: "test", version: "1" });
    await server.connect(serverTransport); await client.connect(clientTransport);
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["ae_list_sessions", "ae_get_project", "ae_run_arbitrary_jsx", "ae_import_subtitles", "workshop_preflight", "agent_acceptor_inspect", "agent_acceptor_status", "agent_goldfish_reviews", "agent_review_cycle_submit", "agent_schedules", "agent_money_status", "agent_money_reserve", "workshop_knowledge_search", "workshop_knowledge_note", "agent_delegate_pause", "agent_delegate_resume", "agent_task_effect", "agent_task_amend", "buzha_message", "buzha_status", "buzha_task", "buzha_control"]));
    const preview = await client.callTool({ name: "ae_run_arbitrary_jsx", arguments: { code: "Привет\nreturn 1;", mode: "preview" } });
    expect(JSON.stringify(preview)).toContain("Preview only"); expect(JSON.stringify(preview)).toContain("Привет");
    await client.close(); await server.close();
  });

  it("enforces bearer auth while a missing token leaves normal routes working", async () => {
    const app = Fastify(); app.get("/api/health", async () => ({ ok: true })); await registerMcpRoutes(app); await app.ready();
    expect((await app.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/mcp", payload: {} })).statusCode).toBe(503);
    process.env.SNARKROUTE_MCP_TOKEN = "test-secret";
    expect((await app.inject({ method: "POST", url: "/mcp", payload: {} })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/mcp", headers: { authorization: "Bearer test-secret" }, payload: {} })).statusCode).toBe(400);
    await app.close();
  });

  it("initializes over Streamable HTTP and lists tools", async () => {
    process.env.SNARKROUTE_MCP_TOKEN = "http-secret";
    const app = Fastify(); await registerMcpRoutes(app); await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address(); if (!address || typeof address === "string") throw new Error("No test port");
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), { requestInit: { headers: { Authorization: "Bearer http-secret" } } });
    const client = new Client({ name: "http-test", version: "1" }); await client.connect(transport);
    expect((await client.listTools()).tools.some((tool) => tool.name === "ae_run_arbitrary_jsx")).toBe(true);
    await transport.terminateSession(); await client.close(); await app.close();
  });

  it("golden button's two modes work over the real Streamable HTTP wire, the transport ChatGPT's SnarkBridge tunnel and Claude Desktop's mcp-remote bridge actually use (not just the in-process SDK pair)", { timeout: 20000 }, async () => {
    process.env.SNARKROUTE_MCP_TOKEN = "http-golden-button-secret";
    const app = Fastify(); await registerMcpRoutes(app); await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address(); if (!address || typeof address === "string") throw new Error("No test port");
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), { requestInit: { headers: { Authorization: "Bearer http-golden-button-secret" } } });
    const client = new Client({ name: "golden-button-http-test", version: "1" }); await client.connect(transport);
    const query = `golden-button real-HTTP wiring test ${randomUUID()}`;

    // "Сначала показать маршрут": a real network round trip, real JSON-RPC over real TCP loopback,
    // same StreamableHTTPClientTransport class mcp-remote (Claude Desktop) wraps over stdio and the
    // same protocol SnarkBridge's tunnel relays for ChatGPT - not the InMemoryTransport pair every
    // other workshop_preflight test in this repo uses. The real-HTTP call itself initializes the
    // agent-ops singleton (lazily, on first tool invocation), so read it only afterwards.
    const preflight = await client.callTool({ name: "workshop_preflight", arguments: { query } });
    const ops = await agentOpsInstance();
    if (!ops) throw new Error("agent-ops singleton did not initialize");
    const before = ops.tasks.list({ limit: 10000 }).length;
    const preflightBody = JSON.parse((preflight.content as Array<{ type: string; text: string }>)[0].text);
    expect(preflightBody.status).toBe("PREFLIGHT_OK");
    expect(preflightBody.catalogCount).toBeGreaterThan(0);
    expect(ops.tasks.list({ limit: 10000 }).length).toBe(before);

    // "Выполнить автономно": the same real network session hands the query to the real Acceptor
    // task store, read back directly from ops.tasks (not the tool's own text), still over real HTTP.
    const submit = await client.callTool({ name: "agent_delegate_submit", arguments: {
      goal: query,
      criteria: [{ id: "wiring", description: "This is a wiring test, not real work; verified by the test itself.", review: "unverifiable", unverifiableReason: "test fixture, cancelled immediately" }],
      allowedExecutors: ["no-such-executor-safe-test-fixture"]
    } });
    const submitBody = JSON.parse((submit.content as Array<{ type: string; text: string }>)[0].text);
    const created = ops.tasks.get(submitBody.taskId);
    expect(created).toBeTruthy();
    expect(created!.spec.goal).toBe(query);
    expect(ops.tasks.list({ limit: 10000 }).length).toBe(before + 1);

    await ops.tasks.cancel(submitBody.taskId, ops.registry.mcpClient("golden-button-http-test"), "Очистка после HTTP-теста проводки.");
    await transport.terminateSession(); await client.close(); await app.close();
  });
});
