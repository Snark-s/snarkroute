import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { snarkcomputeStatus } from "../services/snarkcompute-workshop";
export function registerSnarkcomputeTools(server: McpServer) {
  server.registerTool("snarkcompute_status", { description: "Read-only Protected ModelScope Studio status, free tier and runtime health. Submit deterministic synthetic-image or mesh jobs via shared agent_delegate_submit with executor and sole allowedExecutors entry snarkcompute_cpu, kind agent_tool, explicit network/file-write permissions, structured inputs and independent artifact checks. No owner file uploads.", inputSchema: {}, annotations: { readOnlyHint: true } }, async () => ({ content: [{ type: "text", text: JSON.stringify(await snarkcomputeStatus()) }] }));
}
