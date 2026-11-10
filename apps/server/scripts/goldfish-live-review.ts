/** Live Goldfish review of a real document by the real local models of the live catalog.
 *   node --import tsx scripts/goldfish-live-review.ts <workspace> <document> [context files...]      (from apps/server)
 * Model calls go through the running SnarkRoute route executor (POST /api/routes/run, ai.text, local_openai only,
 * no paid or subscription models), so the server's routing policy and GPU admission stay authoritative. The panel,
 * isolation, calibration and convergence are the same GoldfishReviewService the Acceptor uses. State, calibration
 * and the markdown report are written to a fresh folder under the system temp directory; nothing in the live
 * agent-ops data changes. Prints the report path and a short summary.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentRegistry } from "../src/agent-ops/agents";
import { LocalRouteExecutor, type LocalTextModel } from "../src/agent-ops/executors";
import { GoldfishReviewService } from "../src/agent-ops/goldfish";
import { QuotaLedger } from "../src/agent-ops/quota-ledger";
import { ResourceDispatcher } from "../src/agent-ops/resources";
import { AgentOpsStore } from "../src/agent-ops/store";
import { defaultComputerModeState, effectiveComputerMode } from "../src/agent-ops/computer-mode";
import type { AgentTask, GoldfishLens } from "../src/agent-ops/types";

const [workspace, target, ...context] = process.argv.slice(2);
if (!workspace || !target) throw new Error("usage: goldfish-live-review.ts <workspace> <document> [context...]");
const api = process.env.SNARKROUTE_API_URL ?? "http://127.0.0.1:4317";
const lenses = (process.env.GOLDFISH_LENSES?.split(",") ?? ["requirements", "design_critic", "zoom_out", "comprehension"]) as GoldfishLens[];

/** The running server's catalog is the source of truth (local discovery lives there). */
async function liveLocalModels(): Promise<LocalTextModel[]> {
  const catalog = await (await fetch(`${api}/api/models/for-node/ai.text`)).json() as { models?: Array<{ provider: string; providerModelId: string; displayName?: string; availability?: { status?: string }; metadata?: Record<string, unknown> }> };
  return (catalog.models ?? []).filter(o => o.provider === "local_openai" && o.availability?.status === "available").map(o => {
    const ctx = Number(o.metadata?.contextLength ?? 8192);
    return { provider: "local_openai", providerModelId: o.providerModelId, displayName: o.displayName ?? o.providerModelId, runtimeId: "ollama", contextTokens: Number.isFinite(ctx) ? ctx : 8192 };
  });
}

async function routeText(model: LocalTextModel, prompt: string, signal: AbortSignal) {
  const response = await fetch(`${api}/api/routes/run`, { method: "POST", signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ route: {
    routeVersion: "0.1", route: { id: `goldfish-live-${Date.now()}`, title: "Goldfish live review", author: { name: "SnarkRoute" } },
    nodes: [{ id: "answer", type: "ai.text", params: { model: model.providerModelId, providerModelId: model.providerModelId, executionProvider: model.provider,
      promptBase64: Buffer.from(prompt, "utf8").toString("base64"), max_tokens: 4000, routingPolicy: { allowPaid: false, subscriptionModels: "exclude" } } }], edges: [] } }) });
  const result = await response.json() as Record<string, any>, node = result.nodeResults?.answer ?? {};
  return response.ok && result.status === "succeeded" && typeof node.output?.text === "string" ? { ok: true, text: node.output.text as string } : { ok: false, error: JSON.stringify(node.error ?? result.error ?? response.status).slice(0, 500) };
}

const dir = await mkdtemp(join(tmpdir(), "goldfish-live-"));
const store = new AgentOpsStore(join(dir, "data")), registry = new AgentRegistry([resolve(workspace)], { secret: Buffer.alloc(32, 7) }), ledger = new QuotaLedger();
// In-process bookkeeping only: the GPU admission that matters happens inside the server's route executor.
const dispatcher = new ResourceDispatcher({ mode: async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "free", setAt: "", by: "live-script" } }),
  ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }),
  telemetry: async () => ({ memory: { totalMiB: 64000, usedMiB: 8000, freeMiB: 56000 }, gpu: { name: "server-admitted", totalMiB: 16000, freeMiB: 16000, usedMiB: 0, utilizationPercent: 0 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
const models = await liveLocalModels();
console.log(`local models in the live catalog: ${models.map(m => `${m.providerModelId} (ctx ${m.contextTokens})`).join(", ") || "none"}`);
const service = new GoldfishReviewService({ registry, ledger, dispatcher, store, isolationRoot: join(dir, "goldfish"), reviewers: [],
  localModels: async () => models, localReviewer: model => new LocalRouteExecutor({ pickModel: async () => model, runText: (m, p, s) => routeText(m, p, s) }),
  subscriptionRunsLeft: () => 0 });
const at = new Date().toISOString();
const agent = registry.mcpClient("claude-code");
const goal = process.env.GOLDFISH_GOAL ?? "Integrate the Elephant-Goldfish Model principle of independent architectural review into the shared multi-agent infrastructure: any agent can be the Elephant, any suitable model a Goldfish; reviewers get documents, sources and requirements but not the main agent's reasoning; parallel reviewers; different model families; cloud, subscription and local models through the existing routing; persisted results available to other agents and the Secretary; no second model dispatcher; a development cycle task → design → independent review → fixes → implementation → independent verification; distinguish design critique, code review and real tests; do not turn review into another mechanism that stops tasks for owner approval.";
const task = { id: `t-live-${Date.now()}`, title: "Goldfish live review", agentId: agent.id, state: "awaiting_verification", spec: { goal, workspace: resolve(workspace) }, workdir: resolve(workspace),
  contract: { version: 1, revision: 1, originalGoal: goal, expectedResult: `Design document ${target}`, criteria: [], amendments: [] }, attempts: [{ n: 1, executor: "external", startedAt: at, endedAt: at }], reviewRuns: [],
  chain: { rootTaskId: "live", depth: 0, agents: [agent.id], fingerprints: [] }, excludedExecutors: {}, lockKeys: [], createdAt: at, updatedAt: at, priority: 50, fingerprint: "live" } as unknown as AgentTask;
const started = Date.now();
const result = await service.check(task, { type: "goldfish_review", target, context, lenses, maxRounds: 3 }, new AbortController().signal, async () => {});
const state = Object.values(task.goldfish ?? {})[0];
console.log(`ok=${result.ok} wait=${result.wait ?? "-"} in ${Math.round((Date.now() - started) / 1000)} s`);
console.log(result.detail);
for (const round of state?.rounds ?? []) console.log(`round ${round.n}: clean=${round.clean} families=${round.families.join(",")} reviewers=${round.reviewers.map(r => `${r.lens}:${r.model}:${r.status}:${r.findings.length}`).join(" ")}`);
console.log(`excluded: ${JSON.stringify(state?.excluded ?? {})}`);
console.log(`calls: ${(task.reviewRuns ?? []).length}; report: ${state?.reportPath}`);
