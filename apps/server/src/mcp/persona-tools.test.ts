import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { registerPersonaTools, type PersonaRunner } from "./persona-tools";

async function connect(runner: PersonaRunner) {
  const server = new McpServer({ name: "persona-test", version: "1" });
  registerPersonaTools(server, runner);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await server.connect(b);
  await client.connect(a);
  return { client, close: async () => { await client.close(); await server.close(); } };
}
const payload = (result: unknown) => JSON.parse(((result as { content: { text: string }[] }).content[0]).text);

describe("PersonaCore MCP bridge", () => {
  it("exposes only read-only tools and reads through PersonaCore's own scripts", async () => {
    const calls: { name: string; args: string[]; stdin?: unknown }[] = [];
    const { client, close } = await connect({
      home: () => "I:\\PersonaCore",
      script: async (_home, name, args, stdin) => {
        calls.push({ name, args, stdin });
        if (name === "ideas.py" && args[0] === "search") return "\uFEFF" + JSON.stringify({ query: "красота", matches: [{ score: 8, matched_on: ["Красота чужого послания"], idea: { idea_id: "idea_1", title: "Красота чужого послания", idea: "x".repeat(7000), tags: ["эстетика"] } }] });
        if (name === "ideas.py") return JSON.stringify({ total: 1, ideas: [{ idea_id: "idea_1", title: "Мой последний день", idea: "Киборг заменяет мозг" }] });
        return JSON.stringify([{ event_id: "evt_1", timestamp: "2026-07-10", source: "document", event_type: "document", content: "Теперь уже есть", snippet: "…есть…" }]);
      },
      readText: async () => JSON.stringify({ active_projects: [] })
    });
    try {
      const tools = (await client.listTools()).tools;
      expect(tools.map(tool => tool.name)).toEqual(["persona_status", "persona_ideas_search", "persona_ideas_list", "persona_search_history", "persona_profile"]);
      expect(tools.every(tool => tool.annotations?.readOnlyHint === true)).toBe(true);

      const found = payload(await client.callTool({ name: "persona_ideas_search", arguments: { query: "красота", limit: 3 } }));
      expect(found.data.ideas[0]).toMatchObject({ id: "idea_1", title: "Красота чужого послания", score: 8 });
      expect(found.data.ideas[0].text.length).toBeLessThan(6100);
      expect(calls[0]).toEqual({ name: "ideas.py", args: ["search"], stdin: { query: "красота", limit: 3 } });

      const listed = payload(await client.callTool({ name: "persona_ideas_list", arguments: {} }));
      expect(listed.data).toMatchObject({ total: 1, ideas: [{ id: "idea_1", title: "Мой последний день" }] });

      const history = payload(await client.callTool({ name: "persona_search_history", arguments: { query: "сонет", from: "2026-01-01" } }));
      expect(history.data.results[0]).toMatchObject({ event_id: "evt_1", content: "Теперь уже есть" });
      expect(calls[2].args).toEqual(["сонет", "--limit", "5", "--json", "--from", "2026-01-01"]);

      expect(payload(await client.callTool({ name: "persona_profile", arguments: {} })).data).toEqual({ truncated: false, profile: { active_projects: [] } });
    } finally { await close(); }
  });

  it("reports a missing PersonaCore and script failures as tool errors", async () => {
    const missing = await connect({ home: () => undefined, script: async () => "", readText: async () => "" });
    try {
      const result = await missing.client.callTool({ name: "persona_ideas_list", arguments: {} });
      expect(result.isError).toBe(true);
      expect(payload(await missing.client.callTool({ name: "persona_status", arguments: {} })).data.available).toBe(false);
    } finally { await missing.close(); }
    const broken = await connect({ home: () => "I:\\PersonaCore", script: async () => { throw new Error("PersonaCore ideas.py: boom"); }, readText: async () => "" });
    try {
      const result = await broken.client.callTool({ name: "persona_ideas_search", arguments: { query: "x" } });
      expect(result.isError).toBe(true);
      expect(payload(result).error).toContain("boom");
    } finally { await broken.close(); }
  });
});
