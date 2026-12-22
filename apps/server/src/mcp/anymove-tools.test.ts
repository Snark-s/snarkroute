import { existsSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
vi.mock("../agent-ops", () => ({ agentOpsInstance: () => Promise.resolve({ dispatcher: { acquire: async () => ({ granted: true, lease: { id: "test-lease" } }), release: () => undefined } }) }));
import { registerAnymoveTools } from "./anymove-tools";
const venvSitePackages = "Y:/Приложения/AnyMove/.venv/Lib/site-packages";
// Real AnyMove: its service, Python and workspace. Only on purpose, never in an ordinary run.
const live = process.env.SNARKROUTE_TEST_ALLOW_LIVE === "1";
const pythonDepsReady = live && existsSync(join(venvSitePackages, "torch", "__init__.py")) && existsSync(join(venvSitePackages, "numpy", "__init__.py"));

describe("AnyMove MCP", () => {
  it("registers four tools, returns status, and refuses an unknown example clip", async () => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const server = new McpServer({ name: "anymove-test", version: "1" });
    registerAnymoveTools(server);
    const client = new Client({ name: "test", version: "1" });
    await server.connect(st); await client.connect(ct);
    try {
      const tools = await client.listTools();
      expect(tools.tools.map(t => t.name)).toEqual(expect.arrayContaining(["anymove_status", "anymove_build_rig", "anymove_solve", "anymove_apply"]));
      if (live) expect(JSON.stringify(await client.callTool({ name: "anymove_status", arguments: {} }))).toContain("\"device\":\"cpu\"");
      const bad = await client.callTool({ name: "anymove_solve", arguments: { creature: "dragon", example: "no-such-clip" } });
      expect(bad.isError).toBe(true);
    } finally { await client.close(); await server.close(); }
  });
  it.skipIf(!pythonDepsReady)("solves the bundled dragon_roar example on CPU", async () => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const server = new McpServer({ name: "anymove-test", version: "1" });
    registerAnymoveTools(server);
    const client = new Client({ name: "test", version: "1" });
    await server.connect(st); await client.connect(ct);
    try {
      const result = await client.callTool({ name: "anymove_solve", arguments: { creature: "dragon", example: "dragon_roar" } });
      expect(result.isError).not.toBe(true);
      const data = JSON.parse((result.content as any[])[0].text);
      expect(data.frames).toBeGreaterThan(0);
    } finally { await client.close(); await server.close(); }
  }, 180000);
});
