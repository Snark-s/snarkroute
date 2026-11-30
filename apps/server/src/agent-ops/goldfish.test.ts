import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, beforeAll, afterAll } from "vitest";
import { AgentRegistry } from "./agents";
import { AgentTaskService } from "./tasks";
import { AgentOpsStore } from "./store";
import { LockManager } from "./locks";
import { QuotaLedger } from "./quota-ledger";
import { ResourceDispatcher } from "./resources";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import { GoldfishReviewService, assign, goldfishCheckProblem, modelFamily, submitReviewCycle } from "./goldfish";
import { GoalService } from "./goals";
import type { ExecutorAdapter, ExecutorRunContext, LocalTextModel } from "./executors";
import type { TaskSpec } from "./types";
// 30.11.2026: these tests pin the legacy behaviour (approach ladder, several Acceptor returns, agents
// delegating to themselves), still in the code behind SNARK_SIMPLE=0. The default simple policy: simple-policy.test.ts.
beforeAll(() => { process.env.SNARK_SIMPLE = "0"; });
afterAll(() => { delete process.env.SNARK_SIMPLE; });

const dirs: string[] = [], services: AgentTaskService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) { service.close(); await service.drain(); }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const DEFECT = "On failure the sender retries immediately forever.";
type Reply = (prompt: string, model: string) => string;
const lensOf = (prompt: string) => /You are (\w[\w ]*?) Goldfish/.exec(prompt)?.[1] ?? (prompt.startsWith("You are an independent adjudicator") ? "adjudicator" : "?");
const findings = (...items: Array<{ severity: string; issue: string; scope?: string }>) => JSON.stringify({ findings: items.map(i => ({ scope: "Design", rationale: "because", recommendation: "fix it", ...i })) });
/** Scripted reviewers: the planted defect is a blocker for the design critic; the control document always is. */
const defaultReply: Reply = prompt => {
  const lens = lensOf(prompt);
  if (prompt.includes("Webhook delivery\n\n## Design")) return findings({ severity: "blocker", issue: "infinite immediate retries" });
  if (lens === "Comprehension") return JSON.stringify({ paraphrase: "What this proposes: webhooks. How the existing system works, per this document: a queue.", findings: [] });
  if (lens === "Design Critic" && prompt.includes(DEFECT)) return findings({ severity: "blocker", issue: "retries forever without backoff or idempotency" });
  return findings();
};

async function fixture(options: { fail?: (prompt: string) => string | undefined; reply?: Reply; models?: string[]; codexReviewer?: boolean; run?: (context: ExecutorRunContext, n: number) => Promise<void> } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "goldfish-")); dirs.push(dir);
  const workspace = join(dir, "project"); await mkdir(join(workspace, "src"), { recursive: true });
  await writeFile(join(workspace, "src", "queue.ts"), "// Existing queue: dedupe by idempotencyKey before enqueue.\nexport const queue = [];\n");
  const store = new AgentOpsStore(join(dir, "data")), registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 1) });
  const prompts: Array<{ prompt: string; workdir?: string; model: string }> = [];
  let reply = options.reply ?? defaultReply, executorRuns = 0;
  const elephant: ExecutorAdapter = {
    id: "codex_cli", label: "Elephant", profile: { kinds: ["code_edit", "analysis"], editsFiles: true, shell: true, maxContextTokens: 200000, quality: "high", pause: "none", costTier: "subscription", order: 0 },
    probe: async () => ({ installed: true, authenticated: true, source: "fixture", checkedAt: new Date().toISOString(), model: "gpt-test" }),
    resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
    run: async context => { executorRuns++; await options.run?.(context, executorRuns); return { ok: true, message: "done", summary: "SECRET-ELEPHANT-REASONING: I believe the design is perfect.", model: "gpt-test" }; }
  };
  const reviewer = (id: string, model: string, tier: "local" | "subscription"): ExecutorAdapter => ({
    id, label: `${id} ${model}`, profile: { kinds: ["analysis"], editsFiles: false, shell: false, maxContextTokens: 32000, quality: tier === "local" ? "normal" : "high", pause: "none", costTier: tier, order: 0 },
    probe: async () => ({ installed: true, authenticated: tier === "local" ? null : true, source: "fixture", checkedAt: new Date().toISOString(), model }),
    resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
    run: async context => { prompts.push({ prompt: context.prompt, workdir: context.workdir, model }); const failure = options.fail?.(context.prompt);
      return failure ? { ok: false, failureClass: "process" as const, message: failure } : { ok: true, message: "ok", summary: reply(context.prompt, model), model }; }
  });
  const mode = async () => effectiveComputerMode(defaultComputerModeState());
  const dispatcher = new ResourceDispatcher({ mode, telemetry: async () => ({ memory: { totalMiB: 64000, usedMiB: 8000, freeMiB: 56000 }, cpuCount: 16, capturedAt: new Date().toISOString() }), ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }) });
  const ledger = new QuotaLedger();
  ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "fixture", usedPercent: 0 }, { id: "week", label: "fixture", usedPercent: 0 }] });
  const models: LocalTextModel[] = (options.models ?? ["qwen3:8b", "llama3:8b"]).map(id => ({ provider: "local_openai", providerModelId: id, displayName: id, runtimeId: "ollama", contextTokens: 32000 }));
  let service!: AgentTaskService;
  const goldfish = new GoldfishReviewService({ registry, ledger, dispatcher, store, isolationRoot: join(dir, "data", "goldfish"),
    reviewers: options.codexReviewer ? [reviewer("codex_cli", "gpt-review", "subscription")] : [],
    localModels: async () => models, localReviewer: model => reviewer("local_route", model.providerModelId, "local"),
    subscriptionRunsLeft: task => { const usage = service.budgetUsage(task); return usage.subscriptionRunsLimit - usage.subscriptionRunsUsed; }, approvedTask: id => service.get(id) });
  service = new AgentTaskService({ store, registry, ledger, locks: new LockManager(), dispatcher, adapters: [elephant], mode, apiUrl: "http://127.0.0.1:1", worktreeRoot: join(dir, "worktrees"), tickMs: 60000,
    goldfish, workspace: { alive: async () => false } });
  await service.init(); services.push(service);
  const spec = (check: Partial<import("./types").GoldfishCheck> = {}): TaskSpec => ({ goal: "Design reliable webhook delivery for the existing queue", workspace, executor: "codex_cli",
    criteria: [{ id: "design", description: "Independent Goldfish review converged", review: "machine", checkIndexes: [0] }],
    checks: [{ type: "goldfish_review", target: "design.md", context: ["src/queue.ts"], lenses: ["requirements", "design_critic"], ...check }],
    retry: { maxAttempts: 4, sameFailureLimit: 3, delayMs: 10, maxDelayMs: 50 }, budget: { wallMinutes: 5, subscriptionRuns: 12 } });
  return { service, store, registry, workspace, dir, prompts, spec, agent: registry.mcpClient("test"), executorRuns: () => executorRuns, setReply: (r: Reply) => { reply = r; } };
}
async function until(service: AgentTaskService, id: string, predicate: (task: any) => boolean, timeout = 30000): Promise<any> {
  const start = Date.now();
  for (;;) {
    service.kick(); await service.settle(); const task = service.get(id)!;
    if (predicate(task)) return task;
    if (Date.now() - start > timeout) throw new Error(`stuck: ${task.state}: ${task.reason}`);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}
const goldfishRuns = (task: any) => (task.reviewRuns ?? []).filter((r: any) => r.purpose === "goldfish");

describe("Goldfish review in the shared Acceptor", () => {
  it("classifies model families and keeps the Elephant's family off the panel when others are available", () => {
    expect(modelFamily("codex_cli")).toBe("openai"); expect(modelFamily("claude_code", "sonnet")).toBe("anthropic");
    expect(modelFamily("local_route", "qwen2.5-coder:14b")).toBe("qwen"); expect(modelFamily("local_route", "gpt-oss:20b")).toBe("openai"); expect(modelFamily("local_route", "llama3:8b")).toBe("llama");
    const candidate = (key: string, family: string, tier: "local" | "subscription", quality: "normal" | "high") => ({ key, family, tier, quality, adapter: {} as ExecutorAdapter, probe: {} as any, contextTokens: 32000, fitsSources: true });
    const panel = assign(["requirements", "design_critic", "zoom_out", "comprehension"], [candidate("codex", "openai", "subscription", "high"), candidate("qwen", "qwen", "local", "normal"), candidate("llama", "llama", "local", "normal")], "openai");
    expect([...panel.values()].map(c => c!.family)).not.toContain("openai");
    expect(new Set([...panel.values()].map(c => c!.family)).size).toBe(2);
    const alone = assign(["design_critic"], [candidate("codex", "openai", "subscription", "high")], "openai");
    expect(alone.get("design_critic")?.key).toBe("codex");
  });

  it("rejects malformed contracts at submission", () => {
    expect(goldfishCheckProblem({ type: "goldfish_review", target: "" })).toMatch(/target/);
    expect(goldfishCheckProblem({ type: "goldfish_review", target: "a.md", lenses: ["nonsense" as any] })).toMatch(/lenses/);
    expect(goldfishCheckProblem({ type: "goldfish_review", target: "a.md", maxRounds: 99 })).toMatch(/maxRounds/);
    expect(goldfishCheckProblem({ type: "goldfish_review", target: "a.md", mode: "conformance", approvedTask: "t-20261110-0123abcd" })).toBeUndefined();
  });

  it("finding → continuation → fix → two clean rounds → accepted; reviewers never see history, reports or resolutions", async () => {
    const f = await fixture({ run: async (context, n) => {
      await writeFile(join(context.workdir!, "design.md"), n === 1 ? `# Webhooks\nUse src/queue.ts. ${DEFECT}\n` : "# Webhooks\nUse src/queue.ts. Exponential backoff with idempotency keys.\n");
      if (n === 2) await writeFile(join(context.workdir!, "goldfish-resolution.json"), JSON.stringify({ resolutions: [{ findingId: "design_critic-r1-1", decision: "fixed", reason: "RESOLUTION-REASON-XYZ added backoff" }] }));
    } });
    const { task } = await f.service.submit(f.agent, f.spec());
    const rejected = await until(f.service, task.id, t => t.attempts.length === 2 || t.state === "verified" || t.state === "blocked");
    expect(rejected.attempts.length).toBe(2);
    expect(rejected.reviews.find((r: any) => r.decision === "continue").nextStep).toContain("design_critic-r1-1");
    const done = await until(f.service, task.id, t => ["verified", "blocked", "failed"].includes(t.state));
    expect(done.state).toBe("verified");
    const state = Object.values(done.goldfish!)[0] as any;
    expect(state.rounds.map((r: any) => r.clean)).toEqual([false, true, true]);
    expect(state.converged.rounds).toBe(3);
    expect(state.rounds[1].families.sort()).toEqual(["llama", "qwen"]);
    expect(state.rounds[1].elephantFamily).toBe("openai");
    expect(goldfishRuns(done).length).toBe(2 + 2 * 3); // two local calibrations + two lenses in three rounds
    // Goldfish runs have their own cap and never spend the executor chain's subscription runs (stage G pilot).
    expect(f.service.chainBudget(done.chain.rootTaskId).subscriptionRunsUsed).toBe(f.executorRuns());
    // Nor the task's own allocation, even when the reviewer runs on a subscription executor (pilot G, run 2).
    const ownBefore = f.service.budgetUsage(done).subscriptionRunsUsed;
    (done.reviewRuns ??= []).push({ ...goldfishRuns(done)[0], executor: "codex_cli" });
    expect(f.service.budgetUsage(done).subscriptionRunsUsed).toBe(ownBefore);
    expect(ownBefore).toBe(f.executorRuns());
    for (const { prompt, workdir } of f.prompts) {
      expect(prompt).not.toContain("SECRET-ELEPHANT-REASONING");
      expect(prompt).not.toContain("RESOLUTION-REASON-XYZ");
      expect(prompt).not.toContain("design_critic-r1-1");
      expect(relative(f.workspace, workdir!).startsWith("..")).toBe(true);
      expect(await readdir(workdir!)).toEqual([]);
    }
    // Different model for the same lens in the confirming round (fresh sampling).
    const critic = state.rounds.map((r: any) => r.reviewers.find((v: any) => v.lens === "design_critic").candidate);
    expect(critic[1]).not.toBe(critic[2]);
    const index = await f.store.readState<Record<string, any>>("goldfish-reviews", {});
    expect(Object.values(index)[0]).toMatchObject({ taskId: task.id, converged: true, rounds: 3 });
    expect(await readFile(state.reportPath, "utf8")).toContain("design_critic-r1-1");
  });

  it("the comprehension reader gets the document alone, without the request or source files", async () => {
    const f = await fixture({ run: async context => { await writeFile(join(context.workdir!, "design.md"), "# Webhooks\nSee src/queue.ts.\n"); } });
    const { task } = await f.service.submit(f.agent, f.spec({ lenses: ["comprehension", "requirements"] }));
    await until(f.service, task.id, t => t.state === "verified");
    const reader = f.prompts.find(p => lensOf(p.prompt) === "Comprehension")!.prompt, requirements = f.prompts.find(p => lensOf(p.prompt) === "Requirements")!.prompt;
    expect(reader).not.toContain("REQUEST"); expect(reader).not.toContain("dedupe by idempotencyKey");
    expect(requirements).toContain("Design reliable webhook delivery"); expect(requirements).toContain("dedupe by idempotencyKey");
  });

  it("a checkable contest is settled by an independent judge and its repeats stop blocking; an unquoted contest is rejected without a model", async () => {
    const claim = "claims the queue cannot deduplicate";
    let resolution: unknown = { resolutions: [{ findingId: "design_critic-r1-1", decision: "contest", reason: "queue already dedupes", evidence: [{ path: "src/queue.ts", quote: "this text is not in the file" }] }] };
    const f = await fixture({
      reply: prompt => lensOf(prompt) === "adjudicator"
        ? JSON.stringify({ contests: [...prompt.matchAll(/"findingId":"(design_critic-r\d-1)"/g)].slice(0, 1).map(m => ({ findingId: m[1], upheld: true, reason: "quote shows dedupe" })), repeats: [...prompt.matchAll(/"findingId":"(design_critic-r(\d)-1)"/g)].filter(m => m[2] !== "1").map(m => ({ findingId: m[1], settledId: "design_critic-r2-1" })) })
        // A blocker: since D-15 a design major alone no longer blocks, and this test is about contests and repeats.
        : prompt.includes("Webhook delivery\n\n## Design") ? findings({ severity: "blocker", issue: "loop" }) : lensOf(prompt) === "Design Critic" ? findings({ severity: "blocker", issue: claim }) : findings(),
      run: async (context, n) => { await writeFile(join(context.workdir!, "design.md"), `# Webhooks v${n}\nReuse src/queue.ts.\n`); if (n > 1) await writeFile(join(context.workdir!, "goldfish-resolution.json"), JSON.stringify(resolution)); }
    });
    const { task } = await f.service.submit(f.agent, { ...f.spec(), retry: { maxAttempts: 6, sameFailureLimit: 6, delayMs: 10, maxDelayMs: 50 } });
    const second = await until(f.service, task.id, t => t.attempts.length === 3 || ["verified", "blocked"].includes(t.state));
    const state = Object.values(second.goldfish!)[0] as any;
    expect(state.rejected[0]).toMatchObject({ findingId: "design_critic-r1-1" });
    expect(state.rejected[0].reason).toMatch(/цитаты/);
    expect(f.prompts.some(p => lensOf(p.prompt) === "adjudicator")).toBe(false);
    resolution = { resolutions: [{ findingId: "design_critic-r2-1", decision: "contest", reason: "queue already dedupes", evidence: [{ path: "src/queue.ts", quote: "dedupe by idempotencyKey" }] }] };
    const done = await until(f.service, task.id, t => ["verified", "blocked", "failed"].includes(t.state));
    expect(done.state).toBe("verified");
    const final = Object.values(done.goldfish!)[0] as any;
    expect(final.settled).toEqual([expect.objectContaining({ findingId: "design_critic-r2-1", how: "contested" })]);
    expect(final.rounds.at(-1).repeats).toEqual({ [final.rounds.at(-1).reviewers.find((r: any) => r.lens === "design_critic").findings[0].id]: "design_critic-r2-1" });
  });

  it("waits for reviewers instead of restarting the Elephant when none can run", async () => {
    const f = await fixture({ models: [], run: async context => { await writeFile(join(context.workdir!, "design.md"), "# Webhooks\n"); } });
    const { task } = await f.service.submit(f.agent, f.spec());
    const waiting = await until(f.service, task.id, t => t.reviews?.some((r: any) => r.decision === "wait_resource"));
    expect(waiting.state).toBe("awaiting_verification"); expect(f.executorRuns()).toBe(1);
    expect(waiting.reviews.at(-1).nextStep).toMatch(/исполнитель повторно не запускается/);
  });

  it("excludes a local model that cannot find the planted defect", async () => {
    const f = await fixture({ reply: (prompt, model) => model === "llama3:8b" ? findings() : defaultReply(prompt, model), run: async context => { await writeFile(join(context.workdir!, "design.md"), "# Webhooks\n"); } });
    const { task } = await f.service.submit(f.agent, f.spec());
    const done = await until(f.service, task.id, t => t.state === "verified");
    const state = Object.values(done.goldfish!)[0] as any;
    expect(state.rounds.flatMap((r: any) => r.reviewers.map((v: any) => v.model))).not.toContain("llama3:8b");
    expect(state.rounds.at(-1).diversity).toBe("single_family");
    expect((await f.store.readState<any>("goldfish-calibration", {}))["llama3:8b|goldfish-v1"].passed).toBe(false);
  });

  it("design stage may not touch code; implementation is reviewed against the approved spec and an edited spec is refused", async () => {
    let phase = "design";
    const f = await fixture({ run: async context => {
      if (phase === "design-with-code") { await writeFile(join(context.workdir!, "design.md"), "# Webhooks\n"); await writeFile(join(context.workdir!, "src", "webhook.ts"), "export {};\n"); }
      if (phase === "design") {
        await writeFile(join(context.workdir!, "design.md"), "# Webhooks\nBackoff.\n");
        // The server's own instruction packet for the local shell is not the executor's change.
        await mkdir(join(context.workdir!, ".snarkroute", "agent-context"), { recursive: true });
        await writeFile(join(context.workdir!, ".snarkroute", "agent-context", `${context.task.id}.md`), "packet\n");
      }
      if (phase === "implement") await writeFile(join(context.workdir!, "src", "webhook.ts"), "export const deliver = () => 'backoff';\n");
      if (phase === "implement-and-edit-spec") { await writeFile(join(context.workdir!, "src", "webhook.ts"), "export const deliver = () => 'loop';\n"); await writeFile(join(context.workdir!, "design.md"), "# Webhooks\nLoop is fine.\n"); }
    } });
    const { task: design } = await f.service.submit(f.agent, f.spec());
    expect((await until(f.service, design.id, t => t.state === "verified")).state).toBe("verified");
    phase = "implement";
    const conformance = { mode: "conformance" as const, target: "design.md", context: undefined, lenses: ["conformance" as const], approvedTask: design.id };
    const { task: impl } = await f.service.submit(f.agent, { ...f.spec(conformance), goal: "Implement the approved webhook design", after: [design.id] });
    expect((await until(f.service, impl.id, t => t.state === "verified")).state).toBe("verified");
    const reviewed = f.prompts.filter(p => lensOf(p.prompt) === "Conformance").map(p => p.prompt);
    expect(reviewed[0]).toContain("FILE src/webhook.ts"); expect(reviewed[0]).toContain("Approved specification");
    phase = "implement-and-edit-spec";
    const { task: drift } = await f.service.submit(f.agent, { ...f.spec(conformance), goal: "Implement again, changing the spec", retry: { maxAttempts: 1, sameFailureLimit: 1, delayMs: 10, maxDelayMs: 20 } });
    const refused = await until(f.service, drift.id, t => t.result?.checks?.length > 0);
    expect(refused.result.checks[0].ok).toBe(false); expect(refused.result.checks[0].detail).toMatch(/изменена после приёмки/);
    phase = "design-with-code";
    const { task: leaky } = await f.service.submit(f.agent, { ...f.spec({ target: "design.md", resolution: "other.json" }), goal: "Design again but also write code", retry: { maxAttempts: 1, sameFailureLimit: 1, delayMs: 10, maxDelayMs: 20 } });
    const boundary = await until(f.service, leaky.id, t => t.result?.checks?.length > 0);
    expect(boundary.result.checks[0].detail).toMatch(/src\/webhook\.ts/);
  });
  it("review cycle: one goal, design stage then implementation after it in the same workspace, tests and conformance as separate criteria", async () => {
    const f = await fixture(); f.service.close();
    const goals = new GoalService({ store: f.store, tasks: f.service }); await goals.init();
    await expect(submitReviewCycle({ tasks: f.service, goals }, f.agent, { title: "Webhooks", goal: "Add webhooks", workspace: f.workspace, tests: [] })).rejects.toThrow(/command/);
    const cycle = await submitReviewCycle({ tasks: f.service, goals }, f.agent, { title: "Webhook delivery", goal: "Add webhook delivery", workspace: f.workspace, context: ["src/queue.ts"], tests: [{ type: "command", command: "node", args: ["--test"] }] });
    const design = f.service.get(cycle.designTaskId)!, impl = f.service.get(cycle.implementationTaskId)!;
    expect(cycle.spec).toBe("docs/designs/webhook-delivery.md");
    expect(design.spec.checks![0]).toMatchObject({ type: "goldfish_review", mode: "design", target: cycle.spec, context: ["src/queue.ts"] });
    expect(design.spec.permissions).toMatchObject({ shell: "none" });
    expect(impl.spec.after).toEqual([design.id]); expect(impl.spec.goalId).toBe(cycle.goalId); expect(impl.workdir).toBe(design.workdir);
    expect(impl.contract!.criteria.map(c => c.id)).toEqual(["tests", "conformance"]);
    expect(impl.spec.checks![1]).toMatchObject({ type: "goldfish_review", mode: "conformance", approvedTask: design.id });
    const again = await submitReviewCycle({ tasks: f.service, goals }, f.agent, { title: "Webhook delivery", goal: "Add webhook delivery", workspace: f.workspace, tests: [{ type: "command", command: "node", args: ["--test"] }] });
    expect(again.designTaskId).toBe(design.id);
    // Found by the stage G pilot: an implementation stage must not start when its design stage was not accepted.
    await f.service.cancel(design.id, f.agent, "design not accepted");
    await (f.service as any).tryStart(impl); // the queue's own start path for a due stage (the service is closed here)
    const stopped = f.service.get(impl.id)!;
    expect(stopped.state).toBe("failed"); expect(stopped.attempts).toHaveLength(0); expect(stopped.reason).toMatch(/Предыдущий этап/);
    expect(f.executorRuns()).toBe(0);
  });
  it("D-15: a new design major is carried to the implementation instead of blocking; a repeated or unanswered major blocks", async () => {
    const roundOf = (prompt: string) => Number(/round (\d+)/i.exec(prompt)?.[1] ?? 0);
    // Local reviewers first pass the calibration document (planted blocker); keep its standard answers.
    const calibrated = (reply: Reply): Reply => (prompt, model) => prompt.includes("Webhook delivery\n\n## Design") || prompt.includes(DEFECT) ? defaultReply(prompt, model) : reply(prompt, model);
    // 1) Each panel finds a different major and the judge sees no repeat: the design converges, both majors carried.
    const carried = await fixture({ reply: calibrated(prompt => lensOf(prompt) === "adjudicator" ? JSON.stringify({ contests: [], repeats: [] })
        : lensOf(prompt) === "Design Critic" ? findings({ severity: "major", issue: `different concern ${Math.random()}` }) : findings()),
      run: async context => { await writeFile(join(context.workdir!, "design.md"), "# Webhooks\nUse src/queue.ts with backoff.\n"); } });
    const one = await carried.service.submit(carried.agent, carried.spec());
    const ok = await until(carried.service, one.task.id, t => ["verified", "blocked", "failed"].includes(t.state));
    const s1 = Object.values(ok.goldfish!)[0] as any;
    expect(ok.state).toBe("verified"); expect(s1.rounds.map((r: any) => r.clean)).toEqual([true, true]);
    expect(s1.carried.map((f: any) => f.id)).toEqual(["design_critic-r1-1", "design_critic-r2-1"]);
    // 2) The next panel raises the same major again (the judge says so): persistent, it blocks.
    const repeated = await fixture({ reply: calibrated(prompt => lensOf(prompt) === "adjudicator"
        ? JSON.stringify({ contests: [], repeats: prompt.includes("design_critic-r2-1") ? [{ findingId: "design_critic-r2-1", settledId: "design_critic-r1-1" }] : [] })
        : lensOf(prompt) === "Design Critic" ? findings({ severity: "major", issue: "no idempotency on retry" }) : findings()),
      run: async context => { await writeFile(join(context.workdir!, "design.md"), "# Webhooks\nUse src/queue.ts.\n"); } });
    const two = await repeated.service.submit(repeated.agent, repeated.spec());
    const back = await until(repeated.service, two.task.id, t => t.attempts.length >= 2 || ["verified", "blocked", "failed"].includes(t.state));
    const s2 = Object.values(back.goldfish!)[0] as any;
    expect(s2.rounds[1].open).toContain("design_critic-r2-1"); expect(s2.rounds[1].clean).toBe(false);
    // 3) A major from a round that returned work (a blocker made it unclean) and got no answer stays open in the next round.
    const unanswered = await fixture({ reply: calibrated(prompt => lensOf(prompt) === "adjudicator" ? JSON.stringify({ contests: [], repeats: [] })
        : lensOf(prompt) === "Design Critic" && prompt.includes("v1") ? JSON.stringify({ findings: [{ scope: "Design", rationale: "r", recommendation: "fix", severity: "blocker", issue: "loop" }, { scope: "Retry", rationale: "r", recommendation: "add keys", severity: "major", issue: "no idempotency" }] }) : findings()),
      run: async (context, n) => { await writeFile(join(context.workdir!, "design.md"), `# Webhooks v${n}\nUse src/queue.ts.\n`); } });
    const three = await unanswered.service.submit(unanswered.agent, { ...unanswered.spec(), retry: { maxAttempts: 2, sameFailureLimit: 3, delayMs: 10, maxDelayMs: 50 } });
    const after = await until(unanswered.service, three.task.id, t => (Object.values(t.goldfish ?? {})[0] as any)?.rounds?.length >= 2 || ["verified", "blocked", "failed"].includes(t.state));
    const s3 = Object.values(after.goldfish!)[0] as any;
    expect(s3.rounds[1].open).toContain("design_critic-r1-2"); expect(s3.rounds[1].clean).toBe(false);
    void roundOf;
  }, 60000);
  it("the round cap is per approach: a new approach gets review rounds instead of an immediate refusal (pilot G, run 2)", async () => {
    // The document never loses the planted defect, so no round is ever clean.
    const f = await fixture({ run: async context => { await writeFile(join(context.workdir!, "design.md"), `# Webhooks\nUse src/queue.ts. ${DEFECT}\n`); } });
    const { task } = await f.service.submit(f.agent, { ...f.spec({ maxRounds: 2 }), retry: { maxAttempts: 3, maxStrategies: 2, sameFailureLimit: 3, delayMs: 10, maxDelayMs: 50 } });
    const done = await until(f.service, task.id, t => ["verified", "blocked", "failed", "cancelled"].includes(t.state), 60000);
    const state = Object.values(done.goldfish!)[0] as any;
    const byApproach = new Map<string, number>();
    for (const round of state.rounds) byApproach.set(round.strategy ?? "", (byApproach.get(round.strategy ?? "") ?? 0) + 1);
    expect(done.state).not.toBe("verified");
    expect(byApproach.size).toBeGreaterThanOrEqual(2); // the second approach was actually reviewed
    expect(Math.max(...byApproach.values())).toBeLessThanOrEqual(2); // and no approach got more than maxRounds
  });
  it("D-14: an agent chain past the policy's 6 runs keeps going while the quota ledger is open", async () => {
    const f = await fixture(); f.service.close();
    const { task } = await f.service.submit(f.agent, { ...f.spec(), budget: { wallMinutes: 5, subscriptionRuns: 6 } });
    const at = new Date().toISOString();
    for (let i = 0; i < 7; i++) task.attempts.push({ n: i + 1, executor: "codex_cli", startedAt: at, endedAt: at, outcome: "succeeded" } as any);
    // 12.11.2026: no run counter at all for agent chains; 7 runs past a spec of 6 leave the work open.
    expect(f.service.chainBudget(task.chain.rootTaskId).subscriptionRunsLeft).toBe(Number.POSITIVE_INFINITY);
    for (let i = 0; i < 200; i++) task.attempts.push({ n: 8 + i, executor: "codex_cli", startedAt: at, endedAt: at, outcome: "succeeded" } as any);
    expect(f.service.chainBudget(task.chain.rootTaskId).subscriptionRunsLeft).toBe(Number.POSITIVE_INFINITY);
    // A closed quota window, not a run counter, is what stops automatic work.
    (f.service as any).deps.ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "fixture", usedPercent: 100 }, { id: "week", label: "fixture", usedPercent: 0 }] });
    expect((f.service as any).deps.ledger.availability("codex_cli", "subscription").usable).toBe(false);
  });
  it("a refused GPU/RAM reservation is a wait, never a verdict that disqualifies the model", async () => {
    const f = await fixture({ models: ["qwen3:8b"], fail: prompt => prompt.includes("Webhook delivery\n\n## Design") ? undefined : "Нужно ~1.7 ГБ RAM, доступно 1.5 ГБ с учётом резерва 4.0 ГБ.",
      run: async context => { await writeFile(join(context.workdir!, "design.md"), "# Webhooks\n"); } });
    const { task } = await f.service.submit(f.agent, f.spec());
    const waiting = await until(f.service, task.id, t => t.reviews?.some((r: any) => r.decision === "wait_resource"));
    const state = Object.values(waiting.goldfish!)[0] as any;
    expect(state.disqualified ?? {}).toEqual({}); expect(state.rounds).toEqual([]); expect(f.executorRuns()).toBe(1);
  });
});
