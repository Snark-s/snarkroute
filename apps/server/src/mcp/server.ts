import { CPP_GUIDE, registerCppStyles } from "./cpp-styles-tools";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { aeBridgeService, type AeBridgeService } from "../ae-bridge/service";
import { sameSecret } from "../routes/after-effects";
import { registerAeTools } from "./tools";
import { registerSnarksculptTools, SNARKSCULPT_INSTRUCTIONS } from "./snarksculpt-tools";
import { registerJabberwockTools, type JabberwockMcpContext } from "./jabberwock-tools";
import { registerLocalRuntimeTools } from "./local-runtime-tools";
import { IMAGE_TOOL_INSTRUCTIONS as BASE_IMAGE_TOOL_INSTRUCTIONS, STABLE_DIFFUSION_IMAGE_INSTRUCTIONS, registerImageTools } from "./image-tools";
const IMAGE_TOOL_INSTRUCTIONS = BASE_IMAGE_TOOL_INSTRUCTIONS + STABLE_DIFFUSION_IMAGE_INSTRUCTIONS;
import { COZYCLAY_TOOL_INSTRUCTIONS, registerCozyClayTools } from "./cozyclay-tools";
import { TESSERACT_TOOL_INSTRUCTIONS, registerTesseractTools } from "./tesseract-tools";
import { TECH_RADAR_INSTRUCTIONS, registerTechRadarTools } from "./tech-radar-tools";
import { MODEL_EXPOSURE_INSTRUCTIONS, registerModelExposureTools } from "./model-exposure-tools";
import { AGENT_OPS_INSTRUCTIONS, registerAgentOpsTools } from "./agent-ops-tools";
import { opsContext } from "../agent-ops/context";
import { BUZHA_INSTRUCTIONS, registerBuzhaTools } from "./buzha-tools";
import { HF_ZEROGPU_INSTRUCTIONS, registerHfZeroGpuTools } from "./hf-zerogpu-tools";
import { SNARKBROWSER_INSTRUCTIONS, registerSnarkBrowserTools } from "./snarkbrowser-tools";
import { agentOpsInstance } from "../agent-ops";
import { YUE2_STUDIO_INSTRUCTIONS, registerYue2StudioTools } from "./yue2-studio-tools";
import { BLENDER_WORKFLOWS_INSTRUCTIONS, registerBlenderWorkflowTools } from "./blender-workflow-tools";
import { PATCHY_INSTRUCTIONS, registerPatchyTools } from "./patchy-tools";
import { FORMA_INSTRUCTIONS, registerFormaTools } from "./forma-tools";
import { registerSnarkcomputeTools } from "./snarkcompute-tools";
import { WVY_INSTRUCTIONS, registerWvyTools } from "./wvy-tools";
import { DESIGNOS_INSTRUCTIONS, registerDesignosTools } from "./designos-tools";
import { ANYMOVE_INSTRUCTIONS, registerAnymoveTools } from "./anymove-tools";
import { PERSONA_INSTRUCTIONS, registerPersonaTools } from "./persona-tools";

const instructions = "This server controls local Adobe After Effects and exposes shared SnarkRoute runtime state. Before making After Effects changes, call ae_list_sessions. Before starting heavy local inference, call local_runtime_admission with intent=workload and surface any warnings or blockers instead of blindly starting another GPU-heavy runtime. If exactly one AE session is connected, tools may select it automatically; otherwise pass sessionId. For non-standard operations use ae_run_arbitrary_jsx. JSX executes directly in the currently open After Effects project through the SnarkRoute CEP panel. Arbitrary JSX is intentionally unrestricted and can access the AE DOM and ExtendScript File/Folder APIs. Timeouts stop waiting for a reply but cannot reliably interrupt ExtendScript already running.";
const transports = new Map<string, StreamableHTTPServerTransport>();
/** Agent id of each MCP session, from the client's initialize clientInfo. */
const sessionAgents = new Map<string, () => string>();
const buzhaInstructions = BUZHA_INSTRUCTIONS;

export async function registerMcpRoutes(app: FastifyInstance, jabberwock?: JabberwockMcpContext): Promise<void> {
  if (!process.env.SNARKROUTE_MCP_TOKEN?.trim()) app.log.warn("SNARKROUTE_MCP_TOKEN is not configured; /mcp is disabled. Other SnarkRoute routes remain available.");
  app.post("/mcp", (request, reply) => handlePost(request, reply, jabberwock));
  app.get("/mcp", (request, reply) => handleExisting(request, reply));
  app.delete("/mcp", (request, reply) => handleExisting(request, reply));
  app.addHook("onClose", async () => { for (const transport of transports.values()) await transport.close(); transports.clear(); });
}

async function handlePost(request: FastifyRequest, reply: FastifyReply, jabberwock?: JabberwockMcpContext): Promise<unknown> {
  if (!authorize(request, reply)) return;
  const sessionId = header(request, "mcp-session-id");
  let transport = sessionId ? transports.get(sessionId) : undefined;
  if (!transport && !sessionId && isInitializeRequest(request.body)) {
    const server = createAeMcpServer(aeBridgeService, jabberwock);
    const agentOf = () => `mcp:${server.server.getClientVersion()?.name ?? "unknown-client"}`;
    transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, onsessioninitialized: (id) => { transports.set(id, transport!); sessionAgents.set(id, agentOf); } });
    transport.onclose = () => { if (transport?.sessionId) { transports.delete(transport.sessionId); sessionAgents.delete(transport.sessionId); } };
    await server.connect(transport);
  }
  if (!transport) return reply.code(400).send(jsonError("Invalid or missing MCP session id."));
  // Tool calls run as the connected agent: GPU work they start is dispatched as background agent work, not as the owner's.
  const agentId = sessionId ? sessionAgents.get(sessionId)?.() ?? "mcp:unknown-client" : "mcp:initializing";
  const taskToken = header(request, "x-snarkroute-agent-token");
  const ops = taskToken ? await agentOpsInstance() : undefined;
  const taskId = ops?.registry.verifyTaskToken(taskToken);
  if (taskToken && !taskId) return reply.code(401).send(jsonError("Invalid delegated task token."));
  reply.hijack();
  await opsContext.run({ origin: "agent", agentId, taskId }, () => transport!.handleRequest(request.raw, reply.raw, request.body));
}

async function handleExisting(request: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  if (!authorize(request, reply)) return;
  const sessionId = header(request, "mcp-session-id");
  const transport = sessionId ? transports.get(sessionId) : undefined;
  if (!transport) return reply.code(400).send(jsonError("Invalid or missing MCP session id."));
  reply.hijack();
  await transport.handleRequest(request.raw, reply.raw);
}

export function createAeMcpServer(bridge: AeBridgeService = aeBridgeService, jabberwock?: JabberwockMcpContext): McpServer {
  const server = new McpServer({ name: "snarkroute-after-effects", version: "0.1.0" }, { capabilities: { logging: {} }, instructions: instructions + buzhaInstructions + IMAGE_TOOL_INSTRUCTIONS + MODEL_EXPOSURE_INSTRUCTIONS + COZYCLAY_TOOL_INSTRUCTIONS + TESSERACT_TOOL_INSTRUCTIONS + TECH_RADAR_INSTRUCTIONS + HF_ZEROGPU_INSTRUCTIONS + SNARKBROWSER_INSTRUCTIONS + PATCHY_INSTRUCTIONS + FORMA_INSTRUCTIONS + " SnarkCompute: snarkcompute_status checks the Protected free ModelScope CPU Studio. For synthetic image operations and box OBJ/STL, use agent_delegate_submit with explicit executor snarkcompute_cpu, its sole allowedExecutors entry, kind agent_tool, approved network/file-write, structured inputs and independent artifact checks. Do not upload owner files or use paid fallback." + DESIGNOS_INSTRUCTIONS + WVY_INSTRUCTIONS + YUE2_STUDIO_INSTRUCTIONS + CPP_GUIDE + BLENDER_WORKFLOWS_INSTRUCTIONS + AGENT_OPS_INSTRUCTIONS + SNARKSCULPT_INSTRUCTIONS + ANYMOVE_INSTRUCTIONS + PERSONA_INSTRUCTIONS + (jabberwock ? " Jabberwock routes use the jabberwock_* tools and persistent Supervisor API. Create one route; it runs without per-step client calls. Never transport route operations or results through a ChatGPT web composer." : "") });
  registerAeTools(server, bridge);
  registerSnarksculptTools(server);
  registerLocalRuntimeTools(server);
  registerImageTools(server);
  registerHfZeroGpuTools(server);
  registerSnarkBrowserTools(server);
  registerPatchyTools(server);
  registerFormaTools(server);
  registerSnarkcomputeTools(server);
  registerWvyTools(server);
  registerDesignosTools(server);
  registerAnymoveTools(server);
  registerModelExposureTools(server);
  registerCozyClayTools(server);
  registerTesseractTools(server);
  registerTechRadarTools(server);
  registerYue2StudioTools(server);
  registerBlenderWorkflowTools(server);
  registerCppStyles(server);
  registerPersonaTools(server);
  // D-24: the owner's power of attorney belongs to this MCP session (this server instance), never to a client name.
  const grantSession = `${randomUUID()}${randomUUID()}`;
  registerAgentOpsTools(server, ops => ops.ownerGrants.decorate(ops.registry.mcpClient(server.server.getClientVersion()?.name, server.server.getClientVersion()?.title as string | undefined), grantSession), grantSession);
  registerBuzhaTools(server, ops => ops.registry.mcpClient(server.server.getClientVersion()?.name, server.server.getClientVersion()?.title as string | undefined));
  if (jabberwock) registerJabberwockTools(server, jabberwock);
  return server;
}
function authorize(request: FastifyRequest, reply: FastifyReply): boolean {
  const token = process.env.SNARKROUTE_MCP_TOKEN?.trim();
  if (!token) { void reply.code(503).send({ error: "MCP is disabled: configure SNARKROUTE_MCP_TOKEN in the root .env." }); return false; }
  const value = request.headers.authorization;
  if (!value?.startsWith("Bearer ") || !sameSecret(value.slice(7), token)) { void reply.header("WWW-Authenticate", "Bearer").code(401).send({ error: "Invalid or missing MCP Bearer token." }); return false; }
  return true;
}
function header(request: FastifyRequest, name: string): string | undefined { const value = request.headers[name]; return Array.isArray(value) ? value[0] : value; }
function jsonError(message: string) { return { jsonrpc: "2.0", error: { code: -32000, message }, id: null }; }
