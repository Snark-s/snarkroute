/** Read-only control-plane and runtime discovery. Automatic assignment is disabled;
 * deterministic jobs use the explicitly selected shared-queue executor. */
import { advertisedPortableRecipes } from "./portable-compute";
import type { CatalogStatus } from "../agent-ops/catalog";
const BASE = "https://modelscope.ai/openapi/v1";
const RUNTIME = "https://snarks-snarkcompute.ms.fun";
const REPO = "Snarks/SnarkCompute";
const TIER = "platform/2v-cpu-16g-mem";
type Studio = { id?: string; status?: string; visibility?: string; sdk_type?: string; hardware?: string };
type Hardware = { name?: string; resource_type?: string; supported_sdk_types?: string[] };
export async function snarkcomputeStatus(fetcher: typeof fetch = fetch, credential = process.env.MODELSCOPE_API_KEY, jobCredential = process.env.SNARKCOMPUTE_JOB_KEY) {
  const base = { service: "snarkcompute", repository: REPO, dispatchEnabled: false as const, explicitQueueReady: false, queueExecutor: "snarkcompute_cpu", costUsd: 0, configured: Boolean(credential), jobKeyConfigured: /^[a-f0-9]{64}$/i.test(jobCredential || ""), running: false, freeTierConfirmed: false, privateConfirmed: false, protectedConfirmed: false, sourcePrivateConfirmed: false, runtimeReady: false, imageLabReady: false, videoProxyReady: false, videoTransferMaxBytes: 8*1024*1024, recipes: advertisedPortableRecipes([]), runtimeVersion: null as number | null, platformStatus: "unknown", reason: "Explicit shared-queue executor only; no automatic assignment" };
  if (!credential) return { ...base, reason: "ModelScope credential not configured" };
  async function read<T>(path: string): Promise<T> {
    const response = await fetcher(BASE + path, { headers: { Authorization: "Bearer " + credential }, redirect: "error", signal: AbortSignal.timeout(4000) });
    if (!response.ok) throw Error("Control plane HTTP " + response.status);
    const body = await response.json() as { success?: boolean; data?: T };
    if (body.success !== true || !body.data) throw Error("Control plane response not confirmed");
    return body.data;
  }
  try {
    const [studio, tiers] = await Promise.all([read<Studio>("/studios/" + REPO), read<{ hardware?: Hardware[] }>("/studios/hardware?sdk_type=docker")]);
    if (studio.id !== REPO) return { ...base, reason: "Studio identity not confirmed" };
    const free = studio.hardware === TIER && studio.sdk_type === "docker" && Boolean(tiers.hardware?.some(h => h.name === TIER && h.resource_type === "free" && h.supported_sdk_types?.includes("docker")));
    const privateConfirmed = studio.visibility === "private";
    const protectedConfirmed = studio.visibility === "protected";
    const sourcePrivateConfirmed = privateConfirmed || protectedConfirmed;
    const running = studio.status === "Running";
    const state = { ...base, running, platformStatus: ["Running","Stopped","Deploying","Building","Initialized","Failed"].includes(studio.status ?? "") ? studio.status! : "unknown", freeTierConfirmed: free, privateConfirmed, protectedConfirmed, sourcePrivateConfirmed };
    if (!free || !sourcePrivateConfirmed || !running || !protectedConfirmed || !base.jobKeyConfigured) {
      return { ...state, reason: !free ? "Free hardware not confirmed" : !sourcePrivateConfirmed ? "Source privacy not confirmed" : !running ? "Studio is not running" : !protectedConfirmed ? "Protected runtime mode not confirmed" : "Local job credential not configured" };
    }
    try {
      const response = await fetcher(RUNTIME + "/health", { redirect: "error", signal: AbortSignal.timeout(4000) });
      const body = response.ok ? await response.json() as { service?: string; version?: number; ok?: boolean; execution_enabled?: boolean; operations?: string[]; artifact_transfer?: {version?:number;max_bytes?:number;chunk_bytes?:number;recipes?:string[]} } : {};
      const ready = body.service === "snarkcompute" && body.version === 3 && body.ok === true && body.execution_enabled === true;
      const transfer=body.artifact_transfer;
      const videoTransferMaxBytes=ready&&transfer?.version===1&&transfer.chunk_bytes===1024*1024&&transfer.max_bytes===64*1024*1024&&Array.isArray(transfer.recipes)&&transfer.recipes.includes("video_proxy")?transfer.max_bytes:8*1024*1024;
      return { ...state, videoTransferMaxBytes, runtimeReady: ready, imageLabReady: ready && Array.isArray(body.operations) && body.operations.includes("image_lab"), videoProxyReady: ready && Array.isArray(body.operations) && body.operations.includes("video_proxy"), recipes: advertisedPortableRecipes(ready?body.operations:[]), explicitQueueReady: ready, runtimeVersion: ready ? 3 : null, reason: ready ? base.reason : "Authenticated v3 runtime not ready" };
    } catch { return { ...state, reason: "Runtime health unavailable" }; }
  } catch { return { ...base, reason: "Control plane unavailable" }; }
}
export async function snarkcomputeCatalogStatus(): Promise<CatalogStatus> {
  const s = await snarkcomputeStatus();
  return { registered: true, discovered: s.running || s.freeTierConfirmed, available: s.runtimeReady, verified: { at: "2026-12-12T19:48:47Z", how: "Protected v3 queue accepted synthetic PNG; real Image Lab pixel parity verified" }, checkedAt: new Date().toISOString(), source: "ModelScope control plane and runtime health; explicit queue executor only", detail: s.reason };
}
