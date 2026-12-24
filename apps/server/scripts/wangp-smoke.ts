/**
 * Live smoke for the local WanGP video provider.
 *   tsx apps/server/scripts/wangp-smoke.ts                       -> MCP contract, live catalog, weight readiness
 *   tsx apps/server/scripts/wangp-smoke.ts "a paper boat"        -> also one real generation, submitted to the running Model Gateway
 *   tsx apps/server/scripts/wangp-smoke.ts "a paper boat" t2v_1.3B
 * The probe sets WANGP_ENABLED=1 for this process only: it starts WanGP's MCP child (no weights, no
 * GPU) and lets it exit again. A generation is never called on the provider runner directly — it is
 * submitted as a Model Gateway job, so the gateway queue, its routing policy, the `wangp` runtime
 * lease, the resource dispatcher and the owner's computer mode all apply. By default the job goes
 * through this working copy's own gateway service (the same call the HTTP route makes); with
 * `--http` it is posted to the running server, which then needs WANGP_ENABLED=1 in its own
 * environment and this integration in the code it runs. While a job runs, RAM/VRAM are sampled.
 */
import { registeredPort } from "../../../scripts/local-service-registry.mjs";

const viaHttp = process.argv.includes("--http");
const positional = process.argv.slice(2).filter(value => !value.startsWith("--"));

process.env.WANGP_ENABLED ??= "1";

const { wangpStatus, closeWangpSession, wangpOutputRoots } = await import("../src/services/wangp-local");
const { wangpCatalog, wangpModelsForCatalogV1 } = await import("../src/providers/wangp-local");

const started = Date.now();
const status = await wangpStatus();
console.log("STATUS", JSON.stringify({ available: status.available, state: status.state, version: status.version, apiVersion: status.apiVersion, reason: status.reason }));
console.log("TOOLS", (status.tools ?? []).join(","));
console.log("OUTPUT_ROOTS", wangpOutputRoots().join(" ; "));

const catalog = await wangpCatalog();
console.log("CATALOG", JSON.stringify({ models: catalog.models.length, refused: catalog.refused?.length ?? 0, reason: catalog.reason }));
for (const model of catalog.models) {
  console.log(`  ${model.ready ? "READY  " : "MISSING"} ${model.modelType} · ${model.name}${model.ready ? "" : ` · ${model.reason ?? ""}`}`);
}
for (const item of catalog.refused ?? []) console.log(`  REFUSED ${item.modelType} · ${item.reason}`);
const entries = await wangpModelsForCatalogV1();
console.log("CATALOG_V1", JSON.stringify(entries.map(entry => ({ id: entry.providerModelId, status: entry.availability?.status }))));
console.log("PROBE_SECONDS", ((Date.now() - started) / 1000).toFixed(1));
await closeWangpSession();

const prompt = positional[0];
if (!prompt) {
  const ready = catalog.models.filter(model => model.ready);
  console.log(ready.length
    ? `READY_FOR_GENERATION ${ready.map(model => model.modelType).join(",")} — rerun with a prompt to generate.`
    : "BLOCKED no text-to-video weights are on this computer; a generation would need an explicit download.");
  process.exit(0);
}

const model = positional[1] ?? catalog.models.find(item => item.ready)?.modelType;
if (!model) throw new Error("No WanGP text-to-video model has its weights here; nothing to generate.");

// From here on the Model Gateway does the work: this script only submits, watches and measures.
const jobRequest = {
  capability: "video.generate", nodeType: "ai.video.generate", provider: "wangp_local",
  providerModelId: model, modelId: `wangp_local:${model}`, outputMediaType: "video",
  prompt,
  parameters: { seed: 7 },
  inputs: [], hostType: "api", sourceContext: { client: "wangp-smoke" },
  idempotencyKey: positional[2] ?? `wangp-smoke-${model}-${Date.now()}`
} as const;

const base = `http://127.0.0.1:${registeredPort("snarkroute", "API_PORT")}`;
async function request(path: string, init?: RequestInit): Promise<any> {
  const response = await fetch(base + path, { ...init, signal: AbortSignal.timeout(30_000) });
  const body = await response.json() as any;
  if (!response.ok || body.ok === false) throw new Error(JSON.stringify({ status: response.status, error: body.error }));
  return body;
}

const gateway = viaHttp ? undefined : (await import("../src/model-gateway-jobs/service")).modelGatewayJobService;
const submit = async (): Promise<any> => gateway
  ? gateway.create(jobRequest as never)
  : (await request("/api/model-gateway/jobs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(jobRequest) })).job;
const poll = async (id: string): Promise<any> => gateway
  ? await gateway.get(id)
  : (await request(`/api/model-gateway/jobs/${encodeURIComponent(id)}`)).job;

console.log("TRANSPORT", viaHttp ? `HTTP ${base}` : "in-process model gateway service");
let job = await submit();
console.log("JOB", job.id, model);

const peaks = { rssMiB: 0, vramMiB: 0, samples: 0 };
const sample = async (): Promise<void> => {
  peaks.samples += 1;
  const { execFile } = await import("node:child_process");
  const run = (command: string, args: string[]) => new Promise<string>(resolve => {
    execFile(command, args, { windowsHide: true, timeout: 15_000 }, (_error, stdout) => resolve(String(stdout ?? "")));
  });
  const rss = await run("powershell", ["-NoProfile", "-Command", "(Get-Process python -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum"]);
  const bytes = Number(rss.trim());
  if (Number.isFinite(bytes) && bytes > 0) peaks.rssMiB = Math.max(peaks.rssMiB, Math.round(bytes / 1024 / 1024));
  const vram = await run("nvidia-smi", ["--query-gpu=memory.used", "--format=csv,noheader,nounits"]);
  const used = Number(vram.split(/\r?\n/)[0]?.trim());
  if (Number.isFinite(used) && used > 0) peaks.vramMiB = Math.max(peaks.vramMiB, used);
};

const generationStarted = Date.now();
let lastState: string | undefined;
const deadline = Date.now() + 90 * 60_000;
while (Date.now() < deadline) {
  job = await poll(job.id);
  if (lastState !== job.status) { console.log("STATE", job.status, `${((Date.now() - generationStarted) / 1000).toFixed(1)}s`); lastState = job.status; }
  if (["completed", "failed", "cancelled"].includes(job.status)) break;
  await sample();
  await new Promise(resolve => setTimeout(resolve, 5000));
}
console.log("GENERATION_SECONDS", ((Date.now() - generationStarted) / 1000).toFixed(1));
console.log("PEAKS", JSON.stringify(peaks));
console.log("RESULT", JSON.stringify({ id: job.id, status: job.status, error: job.error, costs: job.costs, result: job.result, outputs: job.outputs }));
console.log("PROVENANCE", JSON.stringify(job.provenance ?? job.result?.provenance ?? null));

// The file itself, in ffprobe's words: a result descriptor alone does not prove a playable video.
const producedPath = job.result?.path ?? job.outputs?.[0]?.path;
if (job.status === "completed" && producedPath) {
  const { execFile } = await import("node:child_process");
  const probe = await new Promise<string>(resolve => {
    execFile("ffprobe", ["-v", "error", "-show_entries", "format=duration,size,format_name:stream=codec_name,width,height,nb_frames,avg_frame_rate", "-of", "json", producedPath],
      { windowsHide: true, timeout: 60_000 }, (error, stdout) => resolve(error ? `ffprobe unavailable: ${error.message}` : String(stdout)));
  });
  console.log("FFPROBE", probe.replace(/\s+/g, " ").trim());
}
process.exit(job.status === "completed" ? 0 : 1);
