import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readYue2StudioStatus } from "../services/yue2-studio";
import { registerYue2StudioRuntime, yue2StudioGateway, type Yue2StudioGateway } from "../services/yue2-studio-mcp";

export const YUE2_STUDIO_INSTRUCTIONS = " YuE2 Studio 5.5 is the owner's local music studio (songs with lyrics and editable scores, stems, karaoke, covers, LoRA training; native engine, Q8 weights). Call yue2_studio_status first, find a Studio tool with yue2_studio_tools (search by words, e.g. 'song create'; ≤8 hits return the input schema), then yue2_studio_call with its name and arguments. Long work returns a job: wait with yue2_studio_call studio_wait instead of polling. GPU work runs inside the shared lease yue2_studio and respects the owner's computer mode; reading is free. Deletions, downloads and installs, raw window clicks, keys, network/storage settings and paid OpenRouter are refused: the owner does them in the Studio window. The owner sees every call in the Studio's window and Activity journal.";

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const failure = (error: unknown) => ({ isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }] });

export function registerYue2StudioTools(server: McpServer, gateway: () => Yue2StudioGateway = yue2StudioGateway) {
  registerYue2StudioRuntime();
  server.registerTool("yue2_studio_status", {
    description: "YuE2 Studio: installed, running, engine reachable, whether a GPU lease is held, and (when running) the Studio's own studio_status: song jobs, stems, karaoke, training, window open.",
    inputSchema: {}, annotations: { readOnlyHint: true }
  }, async () => {
    try {
      const state = await readYue2StudioStatus();
      const studio = state.running ? (await gateway().call("studio_status", {})).structuredContent : undefined;
      return text({ ...state, gpuLeaseHeld: gateway().leaseHeld, studio });
    } catch (error) { return failure(error); }
  });
  server.registerTool("yue2_studio_tools", {
    description: "Search YuE2 Studio's own tool catalog (about 356 tools) by words in name or description. Each hit shows its policy here: read, light, gpu (shared lease) or blocked with the reason. With 8 hits or fewer the full description and inputSchema are returned. Starts the Studio when it is closed.",
    inputSchema: { query: z.string().max(200).default(""), limit: z.number().int().min(1).max(100).default(40) }, annotations: { readOnlyHint: true }
  }, async ({ query, limit }) => {
    try { return text(await gateway().search(query, limit)); } catch (error) { return failure(error); }
  });
  server.registerTool("yue2_studio_call", {
    description: "Call one YuE2 Studio tool by name with its arguments (look them up with yue2_studio_tools). Read and light tools run at once; GPU work (song_create, stems, karaoke, score, training...) takes the shared GPU lease yue2_studio and keeps it until the Studio is idle; blocked tools are refused with the reason. Returns the Studio's own result.",
    inputSchema: { tool: z.string().min(1).max(120).regex(/^[a-z0-9_]+$/), arguments: z.record(z.unknown()).default({}) }
  }, async ({ tool, arguments: args }) => {
    try {
      const { policy, ...result } = await gateway().call(tool, args);
      const content = (result.content ?? []).filter(item => item.type === "text" || item.type === "image");
      return { content: [...content, { type: "text", text: `policy: ${policy.kind}` }], isError: result.isError === true } as never;
    } catch (error) { return failure(error); }
  });
}
