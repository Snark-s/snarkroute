import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { snarkcomputeStatus } from "../services/snarkcompute-workshop";
export function registerSnarkcomputeTools(server: McpServer) {
  server.registerTool("snarkcompute_status", { description: "Read-only private ModelScope Studio control-plane status, running state and free tier. Job execution remains disabled until authenticated end-to-end verification.", inputSchema: {}, annotations: { readOnlyHint: true } }, async () => ({ content: [{ type: "text", text: JSON.stringify(await snarkcomputeStatus()) }] }));
}
