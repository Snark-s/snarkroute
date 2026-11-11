/** Explicit managed-start smoke. No generation or downloads; weights stay shared. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadRootEnv } from "../src/services/env-loader";
import { localServiceUrl } from "../src/services/local-service-endpoints";
import { readStableDiffusionStatus, startStableDiffusion } from "../src/services/stable-diffusion-local";

loadRootEnv();
const client = new Client({ name: "snarkroute-sd-managed-smoke", version: "1.0" });
const token = process.env.SNARKROUTE_MCP_TOKEN;
if (!token) throw new Error("SNARKROUTE_MCP_TOKEN is required for the resource dispatcher.");
const transport = new StreamableHTTPClientTransport(new URL("/mcp", localServiceUrl("snarkroute")), {
  requestInit: { headers: { Authorization: `Bearer ${token}` } }
});
let leaseId: string | undefined;
try {
  await client.connect(transport);
  const acquired = await client.callTool({ name: "agent_resource_acquire", arguments: {
    class: "heavy", runtimeId: "stable_diffusion", vramMiB: 6144, ramMiB: 2048, cpuSlots: 2,
    ttlMinutes: 30, purpose: "Owner-requested SD reinstall: verify managed startup with existing checkpoints and extensions"
  } }, undefined, { timeout: 30_000 });
  const result = JSON.parse(acquired.content.find((part: any) => part.type === "text")?.text as string || "{}");
  if (acquired.isError || !result.granted || !result.leaseId) throw new Error(`Resource dispatcher declined: ${JSON.stringify(result)}`);
  leaseId = result.leaseId;
  console.log("LEASE", leaseId);
  // Opt in only this smoke process. Persistent server flag is enabled after readiness.
  process.env.STABLE_DIFFUSION_ENABLED = "1";
  console.log("START", JSON.stringify(await startStableDiffusion()));
  const deadline = Date.now() + 15 * 60_000;
  let nextReport = 0;
  while (Date.now() < deadline) {
    const state = await readStableDiffusionStatus();
    if (state.online) { console.log("READY", JSON.stringify(state)); break; }
    if (state.state === "error") throw new Error(state.error || "SD failed during startup");
    if (Date.now() > nextReport) { console.log("WAIT", JSON.stringify(state)); nextReport = Date.now() + 30_000; }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  if (!(await readStableDiffusionStatus()).online) throw new Error("Managed SD startup timed out.");
} finally {
  if (leaseId) await client.callTool({ name: "agent_resource_release", arguments: { leaseId } }, undefined, { timeout: 30_000 }).catch(error => console.error("LEASE_RELEASE", error.message));
  await transport.terminateSession().catch(() => undefined);
  await client.close();
}
// The service watcher intentionally lives as long as its host. This one-shot host
// exits; the windowless SD child is independently managed and keeps running.
process.exit(0);
