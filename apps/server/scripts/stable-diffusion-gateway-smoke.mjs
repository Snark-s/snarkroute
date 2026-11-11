/** Real zero-cost generation through the existing SnarkRoute HTTP Model Gateway. */
import { readFile, writeFile } from "node:fs/promises";
import { registeredPort } from "../../../scripts/local-service-registry.mjs";

const base = "http://127.0.0.1:" + registeredPort("snarkroute", "API_PORT");
async function request(path, init) {
  const response = await fetch(base + path, { ...init, signal: AbortSignal.timeout(30_000) });
  const body = await response.json();
  if (!response.ok || body.ok === false) throw new Error(JSON.stringify({ status: response.status, error: body.error }));
  return body;
}
const report = new URL("../data/stable-diffusion-gateway-smoke.json", import.meta.url);
const cold = process.argv.includes("--cold");
const inventory = cold ? undefined : await request("/api/local-stable-diffusion/models");
const previous = cold ? JSON.parse(await readFile(report, "utf8")) : undefined;
if (cold && previous.request?.provider !== "stable_diffusion") throw new Error("No earlier WebUI checkpoint observation to reuse.");
const model = cold ? { title: previous.request.providerModelId } : inventory.models.find(model => model.modelName === "Deliberate_v6");
if (!model) throw new Error("The owner's Deliberate_v6 checkpoint was not reported by WebUI.");
if (cold) await request("/api/system/local-runtimes/stable_diffusion/stop", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
const created = await request("/api/model-gateway/jobs", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    capability: "image.generate", nodeType: "ai.image.generate", provider: "stable_diffusion",
    providerModelId: model.title, modelId: "stable_diffusion:" + model.title, outputMediaType: "image",
    prompt: "A red ceramic teapot on a wooden table, soft daylight, detailed studio photograph",
    parameters: { width: 512, height: 512, steps: 8, cfgScale: 7, seed: 42, samplerName: "Euler a" },
    inputs: [], hostType: "api", sourceContext: { client: "integration-smoke" },
    idempotencyKey: process.argv.slice(2).find(value => !value.startsWith("--")) || "sd-reinstall-20261111-gateway-v1"
  })
});
let job = created.job;
await writeFile(report, JSON.stringify(job, null, 2));
console.log("JOB", job.id, model.title);
let lastState;
const deadline = Date.now() + 15 * 60_000;
while (Date.now() < deadline) {
  job = (await request("/api/model-gateway/jobs/" + encodeURIComponent(job.id))).job;
  if (lastState !== job.status) { console.log("STATE", job.status); lastState = job.status; }
  if (["completed", "failed", "cancelled"].includes(job.status)) break;
  await new Promise(resolve => setTimeout(resolve, 3000));
}
await writeFile(report, JSON.stringify(job, null, 2));
console.log("RESULT", JSON.stringify({ id: job.id, status: job.status, error: job.error, costs: job.costs, result: job.result }));
if (job.status !== "completed") process.exitCode = 1;
