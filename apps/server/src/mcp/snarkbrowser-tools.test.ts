import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import type { SnarkBrowserService } from "../services/snarkbrowser/service";
import { registerSnarkBrowserTools } from "./snarkbrowser-tools";

describe("SnarkBrowser MCP tools", () => {
  it("exposes reads and D-26 tools with accurate annotations and returns the screenshot as an image", async () => {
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
      expect(tools.map(tool => tool.name)).toEqual(["web_read", "snarkbrowser_read", "snarkbrowser_form", "snarkbrowser_screenshot", "snarkbrowser_dom", "snarkbrowser_links", "snarkbrowser_fill", "snarkbrowser_act", "snarkbrowser_sessions", "snarkbrowser_live", "snarkbrowser_evaluate", "snarkbrowser_status"]);
      expect(tools.filter(tool => tool.annotations?.readOnlyHint === false).map(tool => tool.name)).toEqual(["snarkbrowser_fill", "snarkbrowser_act", "snarkbrowser_live"]);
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
      await client.callTool({ name: "snarkbrowser_fill", arguments: { url: "https://example.com/", taskId: "fixture", fields: [{ selector: "#name", value: "Test" }], screenshot: false } });
      expect(calls.at(-1)).toMatchObject({ taskId: "fixture", steps: [{ action: "fill", selector: "#name", value: "Test" }], include: { screenshot: false } });
      const tabId = "2afe98a0-bcf6-4a8c-a057-fd65830ec206";
      await client.callTool({ name: "snarkbrowser_read", arguments: { tabId, taskId: "fixture", include: { aria: true } } });
      expect(calls.at(-1)).toMatchObject({ tabId, taskId: "fixture", include: { aria: true } });
      expect(calls.at(-1)?.url).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });
});
