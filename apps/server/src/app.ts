import cors from "@fastify/cors";
import Fastify from "fastify";
import { ensureDevUsers } from "./auth/adapters";
import { registerAdminRoutes } from "./routes/admin";
import { registerAssetRoutes } from "./routes/assets";
import { registerAuthRoutes } from "./routes/auth";
import { registerBillingRoutes } from "./routes/billing";
import { registerCanvasActionSessionRoutes } from "./routes/canvas-action-sessions";
import { registerDevRoutes } from "./routes/dev";
import { registerExecutionRoutes, registerRunResultRoutes } from "./routes/execution";
import { registerLedgerRoutes } from "./routes/ledger";
import { registerLibraryRoutes } from "./routes/libraries";
import { registerLocalStableDiffusionRoutes } from "./routes/local-stable-diffusion";
import { registerModelIconRoutes } from "./routes/model-icons";
import { registerModelRoutes } from "./routes/models";
import { registerDecisionRoutes } from "./routes/decisions";
import { registerModelGatewayJobRoutes } from "./routes/model-gateway-jobs";
import { registerCozyClayModelGateway } from "./routes/cozyclay-model-gateway";
import { registerNodeCatalogRoutes } from "./routes/nodes";
import { registerImageLabRoutes } from "./routes/image-lab";
import { registerNodePackageRoutes } from "./routes/node-packages";
import { registerPromptLibraryRoutes, refreshPromptLibraryCache } from "./routes/prompt-library";
import { registerProviderRoutes } from "./routes/providers";
import { registerRouteDocumentRoutes } from "./routes/route-documents";
import { registerSettingsRoutes } from "./routes/settings";
import { registerSystemRoutes } from "./routes/system";
import { registerSnarksculptRoutes } from "./routes/snarksculpt";
import { registerPersonaAgentRoutes } from "./routes/persona-agent";
import { registerOwnerLibraryRoutes } from "./routes/owner-libraries";
import { registerManifestationRoutes } from "./routes/manifestation";
import { registerJabberwockSupervisorRoutes } from "./routes/jabberwock-supervisor";
import { JabberwockMemoryService } from "./jabberwock-memory/service";
import { SupervisorBridge } from "./jabberwock-memory/supervisor-bridge";
import { registerWorldLabsMarbleRoutes } from "./routes/worldlabs-marble";
import { registerAfterEffectsRoutes } from "./routes/after-effects";
import { registerH3Routes } from "./routes/h3";
import { registerMcpRoutes } from "./mcp/server";
import { registerPortableToolJobRoutes } from "./routes/tool-jobs";
import { startModelPricingRefreshScheduler } from "./billing/model-pricing-refresh-scheduler";
import { startRadarScheduler } from "./services/radar";
import { registerTechRadarRoutes } from "./routes/tech-radar";
import { registerSnarkBrowserRoutes } from "./routes/snarkbrowser";
import { registerEmberWorkshopRoutes } from "./routes/ember-workshop";
import { registerGeminiWorkshopRoutes } from "./routes/gemini-workshop";
import { registerPultRoutes } from "./routes/pult";
import { registerClaudeSubscriptionRoutes } from "./routes/claude-subscription";
import { registerChatGptSubscriptionRoutes } from "./routes/chatgpt-subscription";
import { registerAgentOpsRoutes } from "./routes/agent-ops";
import { appMode, assertProductionSafety } from "./services/env";
import { loadRootEnv } from "./services/env-loader";
import { createDecisionRuntimeFromEnv } from "./services/decision-runtime";
import { jabberwockSource, registerProjectionSource } from "./agent-ops/registry";
import { registerJabberwockRuntime } from "./agent-ops/jabberwock-executor";
import { localBrowserOriginAllowed, registerLocalHttpBoundary } from './services/local-http-boundary';
export function buildServer() {
  loadRootEnv();
  assertProductionSafety();
  const app = Fastify({ logger: true, bodyLimit: 250 * 1024 * 1024 });
  const decisionRuntime = createDecisionRuntimeFromEnv();
  const jabberwockMemory = appMode() === "local" ? new JabberwockMemoryService() : null;
  const supervisorBridge = jabberwockMemory ? new SupervisorBridge(jabberwockMemory, { decisionExecutor: decisionRuntime.executor }) : null;
  app.addHook("onClose", async () => decisionRuntime.close());
  if (jabberwockMemory) app.addHook("onClose", async () => jabberwockMemory.close());
  // D4: Jabberwock routes appear in the shared work registry (read-only projection).
  if (jabberwockMemory) registerProjectionSource(jabberwockSource(limit => jabberwockMemory.list_routes(limit)));
  if (appMode() === 'local') registerLocalHttpBoundary(app);
  app.register(cors, { origin: appMode() === 'local'
    ? (origin, callback) => callback(null, localBrowserOriginAllowed(origin))
    : true, credentials: true });
  registerAfterEffectsRoutes(app);
  void ensureDevUsers();
  void refreshPromptLibraryCache();
  void registerAdminRoutes(app);
  void registerDevRoutes(app);
  void registerAuthRoutes(app);
  void registerBillingRoutes(app);
  void registerSettingsRoutes(app);
  void registerH3Routes(app);
  void registerSystemRoutes(app);
  if (appMode() === "local") registerSnarksculptRoutes(app);
  if (appMode() === "local") registerTechRadarRoutes(app);
  if (appMode() === "local") registerSnarkBrowserRoutes(app);
  if (appMode() === "local") void registerEmberWorkshopRoutes(app);
  if (appMode() === "local") void registerGeminiWorkshopRoutes(app);
  if (appMode() === "local") registerPultRoutes(app);
  if (appMode() === "local") registerClaudeSubscriptionRoutes(app);
  if (appMode() === "local") registerChatGptSubscriptionRoutes(app);
  // Unit tests that build the whole server do not start background probes and schedulers.
  if (appMode() === "local" && process.env.AGENT_OPS_DISABLED !== "1" && (!process.env.VITEST || process.env.AGENT_OPS_IN_TESTS === "1")) registerAgentOpsRoutes(app);
  void registerPersonaAgentRoutes(app);
  if (appMode() === "local") registerOwnerLibraryRoutes(app);
  if (appMode() === "local") registerManifestationRoutes(app);
  const routeRunner = jabberwockMemory && supervisorBridge ? registerJabberwockSupervisorRoutes(app, jabberwockMemory, supervisorBridge) : null;
  // D5: the agent-ops queue can hand a task to the Supervisor (opt-in executor "jabberwock").
  registerJabberwockRuntime(jabberwockMemory && routeRunner ? { memory: jabberwockMemory, runner: routeRunner } : undefined);
  void registerMcpRoutes(app, jabberwockMemory && supervisorBridge && routeRunner ? { memory: jabberwockMemory, bridge: supervisorBridge, runner: routeRunner } : undefined);
  registerDecisionRoutes(app, decisionRuntime);
  void registerModelRoutes(app, decisionRuntime.executor);
  void registerModelGatewayJobRoutes(app);
  registerCozyClayModelGateway(app);
  void registerProviderRoutes(app);
  void registerPortableToolJobRoutes(app);
  void registerNodeCatalogRoutes(app);
  registerImageLabRoutes(app);
  void registerNodePackageRoutes(app);
  void registerCanvasActionSessionRoutes(app);
  void registerRouteDocumentRoutes(app);
  void registerLocalStableDiffusionRoutes(app);
  void registerWorldLabsMarbleRoutes(app);
  void registerPromptLibraryRoutes(app);
  void registerModelIconRoutes(app);
  void registerAssetRoutes(app);
  void registerLibraryRoutes(app);
  void registerExecutionRoutes(app);
  void registerRunResultRoutes(app);
  void registerLedgerRoutes(app);
  startModelPricingRefreshScheduler();
  const stopRadarScheduler = startRadarScheduler();
  app.addHook("onClose", async () => stopRadarScheduler());
  return app;
}

function localCorsOrigin(origin: string | undefined, callback: (error: Error | null, allowed: boolean) => void): void {
  if (!origin) return callback(null, true);
  if (appMode() === "local" && (origin === "null" || origin.startsWith("file://"))) return callback(null, true);
  try {
    const parsed = new URL(origin);
    const hostname = parsed.hostname.toLowerCase();
    const configuredOrigins = [process.env.APP_WEB_URL, process.env.PUBLIC_APP_URL]
      .flatMap((value) => { try { return value?.trim() ? [new URL(value).origin] : []; } catch { return []; } });
    callback(null, hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname.endsWith(".localhost") || configuredOrigins.includes(parsed.origin));
  } catch {
    callback(null, false);
  }
}
