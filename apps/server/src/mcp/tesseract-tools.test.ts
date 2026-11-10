import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, it, expect } from "vitest";
import { registerTesseractTools } from "./tesseract-tools";
describe("Tesseract MCP", () => {
    it("discovers the tools, validates renderer parameters, and returns project errors without calling a shell", async () => {
        const server = new McpServer({ name: "tesseract-test", version: "1" });
        let mutations = 0;
        registerTesseractTools(server, { status: async () => ({ installed: true }), project: async () => { mutations++; throw new Error("revision changed"); }, render: async () => { throw new Error("owner busy"); } });
        const [a, b] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "test", version: "1" });
        await server.connect(b);
        await client.connect(a);
        try {
            expect((await client.listTools()).tools.map(t => t.name)).toEqual(["tesseract_status", "tesseract_project", "tesseract_render"]);
            expect(JSON.stringify(await client.callTool({ name: "tesseract_status", arguments: {} }))).toContain('installed');
            const result = await client.callTool({ name: "tesseract_project", arguments: { operation: "apply", project: "scene.tsrct" } });
            expect(result.isError).toBe(true);
            expect(mutations).toBe(1);
            const invalid = await client.callTool({ name: "tesseract_render", arguments: { project: "scene.tsrct", output: "x.png", samples: -1 } });
            expect(invalid.isError).toBe(true);
        }
        finally {
            await client.close();
            await server.close();
        }
    });
});
