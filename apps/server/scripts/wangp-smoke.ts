/**
 * Live smoke for the local WanGP video provider — the same code path the Model Gateway uses.
 *   tsx apps/server/scripts/wangp-smoke.ts                       -> MCP contract, live catalog, weight readiness
 *   tsx apps/server/scripts/wangp-smoke.ts "a paper boat"        -> also one real generation through the Gateway runner
 *   tsx apps/server/scripts/wangp-smoke.ts "a paper boat" t2v_1.3B
 * Sets WANGP_ENABLED=1 for this process only: the probe starts WanGP's MCP child (no weights, no
 * GPU) and lets it exit again. A generation goes through the `wangp` runtime lease, so the resource
 * dispatcher and the owner's computer mode decide whether it may run at all.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.WANGP_ENABLED ??= "1";

const { wangpStatus, closeWangpSession, wangpOutputRoots } = await import("../src/services/wangp-local");
const { wangpCatalog, wangpModelsForCatalogV1, createWangpVideoRunner } = await import("../src/providers/wangp-local");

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

const prompt = process.argv[2];
if (!prompt) {
  const ready = catalog.models.filter(model => model.ready);
  console.log(ready.length
    ? `READY_FOR_GENERATION ${ready.map(model => model.modelType).join(",")} — rerun with a prompt to generate.`
    : "BLOCKED no text-to-video weights are on this computer; a generation would need an explicit download.");
  await closeWangpSession();
  process.exit(0);
}

const model = process.argv[3] ?? catalog.models.find(item => item.ready)?.modelType;
if (!model) throw new Error("No WanGP text-to-video model has its weights here; nothing to generate.");
const outputDirectory = join(await mkdtemp(join(tmpdir(), "wangp-smoke-")), "out");
const generationStarted = Date.now();
const result = await createWangpVideoRunner()({
  node: { id: "generate", type: "ai.video.generate" },
  params: { prompt, providerModelId: model, seed: 7 },
  inputs: {},
  context: { outputDirectory, runId: "wangp-smoke", reportProgress: async (value: number, stage?: string) => console.log("PROGRESS", value, stage ?? "") }
} as never) as Record<string, any>;
console.log("GENERATION_SECONDS", ((Date.now() - generationStarted) / 1000).toFixed(1));
console.log("VIDEO", JSON.stringify(result.output.video));
console.log("COST", JSON.stringify({ estimated: result.output.estimatedCost, actual: result.output.actualCost, usage: result.providerUsage }));
console.log("PROVENANCE", JSON.stringify(result.provenance));
await closeWangpSession();
