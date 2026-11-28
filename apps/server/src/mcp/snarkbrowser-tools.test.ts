import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import type { SnarkBrowserService } from "../services/snarkbrowser/service";
import { registerSnarkBrowserTools } from "./snarkbrowser-tools";

describe("SnarkBrowser MCP tools", () => {
  it("expose the read-only browser tools, pass the right include set and return the screenshot as an image", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const fake = {
      read: async (input: Record<string, unknown>) => { calls.push(input); return { ok: true, method: "browser", url: input.url, untrusted: true, diagnostics: {}, screenshot: (input.include as { screenshot?: boolean })?.screenshot ? { path: "C:/x.png", width: 10, height: 10, preview: { mimeType: "image/jpeg", data: "QUJD", width: 10, height: 10 } } : undefined }; },
      webRead: async (input: Record<string, unknown>) => { calls.push({ web: true, ...input }); return { ok: true, method: "fetch", url: input.url, attempts: [], untrusted: true }; },
      status: () => ({ ok: true, state: "stopped" })
    } as unknown as SnarkBrowserService;
    const server = new McpServer({ name: "snarkbrowser-test", version: "1" });
    registerSnarkBrowserTools(server, () => fake);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await server.connect(b);
    await client.connect(a);
    try {
      const tools = (await client.listTools()).tools;
      expect(tools.map(tool => tool.name)).toEqual(["web_read", "snarkbrowser_read", "snarkbrowser_form", "snarkbrowser_screenshot", "snarkbrowser_dom", "snarkbrowser_links", "snarkbrowser_evaluate", "snarkbrowser_status"]);
      expect(tools.every(tool => tool.annotations?.readOnlyHint === true)).toBe(true);
      await client.callTool({ name: "web_read", arguments: { url: "https://example.com/" } });
      await client.callTool({ name: "snarkbrowser_form", arguments: { url: "https://forms.yandex.ru/u/x/" } });
      const shot = await client.callTool({ name: "snarkbrowser_screenshot", arguments: { url: "https://example.com/" } });
      expect(calls[0]).toMatchObject({ web: true, url: "https://example.com/", tool: "web_read" });
      expect(calls[1]).toMatchObject({ include: { form: true, text: false }, tool: "snarkbrowser_form" });
      const content = shot.content as Array<{ type: string; text?: string; data?: string }>;
      expect(content.map(part => part.type)).toEqual(["text", "image"]);
      expect(content[0].text).not.toContain("QUJD"); // the preview travels once, as an image
      const invalid = await client.callTool({ name: "snarkbrowser_read", arguments: { url: "not a url" } });
      expect(invalid.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
