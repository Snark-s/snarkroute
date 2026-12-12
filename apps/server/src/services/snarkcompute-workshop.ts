/** Read-only control-plane discovery. Runtime dispatch stays off until its
 * separate application access and end-to-end job checks are verified. */
import type { CatalogStatus } from "../agent-ops/catalog";

const BASE = "https://modelscope.ai/openapi/v1";
const REPO = "Snarks/SnarkCompute";
const TIER = "platform/2v-cpu-16g-mem";
type Studio = { id?: string; status?: string; visibility?: string; sdk_type?: string; hardware?: string };
type Hardware = { name?: string; resource_type?: string; supported_sdk_types?: string[] };
export async function snarkcomputeStatus(fetcher: typeof fetch = fetch, credential = process.env.MODELSCOPE_API_KEY) {
  const base = { service: "snarkcompute", repository: REPO, dispatchEnabled: false as const, costUsd: 0, configured: Boolean(credential), running: false, freeTierConfirmed: false, privateConfirmed: false, platformStatus: "unknown", reason: "Application job access is not verified" };
  if (!credential) return { ...base, reason: "ModelScope credential not configured" };
  async function read<T>(path: string): Promise<T> {
    const response = await fetcher(BASE + path, { headers: { Authorization: "Bearer " + credential }, redirect: "error", signal: AbortSignal.timeout(5000) });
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
    return { ...base, running: studio.status === "Running", platformStatus: ["Running","Stopped","Deploying","Initialized","Failed"].includes(studio.status ?? "") ? studio.status! : "unknown", freeTierConfirmed: free, privateConfirmed, reason: !free ? "Free hardware not confirmed" : !privateConfirmed ? "Private access not confirmed" : base.reason };
  } catch {
    return { ...base, reason: "Control plane unavailable" };
  }
}
export async function snarkcomputeCatalogStatus(): Promise<CatalogStatus> {
  const s = await snarkcomputeStatus();
  return { registered: true, discovered: s.running || s.freeTierConfirmed, available: false, verified: null, checkedAt: new Date().toISOString(), source: "ModelScope control plane; job dispatch disabled", detail: s.reason };
}
