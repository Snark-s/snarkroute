import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRegistry } from "./agents";
import { AgentTaskService } from "./tasks";
import { AgentOpsStore } from "./store";
import { LockManager } from "./locks";
import { QuotaLedger } from "./quota-ledger";
import { ResourceDispatcher } from "./resources";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import type { ExecutorAdapter } from "./executors";
import type { TaskSpec } from "./types";
import { attemptLimit, simplePolicy, strategyLimit, SIMPLE_MAX_ATTEMPTS } from "./simple-policy";
import { isOwnerGoal } from "./goals";

const dirs: string[] = [], services: AgentTaskService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) { service.close(); await service.drain(); }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "simple-")); dirs.push(dir);
  const workspace = join(dir, "project"); await mkdir(workspace, { recursive: true });
  const store = new AgentOpsStore(join(dir, "data")), registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 1) });
  let calls = 0;
  const adapter: ExecutorAdapter = {
    id: "codex_cli", label: "Controlled executor", profile: { kinds: ["code_edit", "analysis"], editsFiles: true, shell: true, maxContextTokens: 200000, quality: "high", pause: "none", costTier: "subscription", order: 0 },
    probe: async () => ({ installed: true, authenticated: true, source: "fixture", checkedAt: new Date().toISOString() }),
    resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
    // Never produces the checked file: every run is turned back by the machine check.
    run: async () => { calls++; return { ok: true, message: "готово", summary: "done" }; }
  };
  const mode = async () => effectiveComputerMode(defaultComputerModeState());
  const dispatcher = new ResourceDispatcher({ mode, telemetry: async () => ({ memory: { totalMiB: 64000, usedMiB: 8000, freeMiB: 56000 }, cpuCount: 16, capturedAt: new Date().toISOString() }), ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }) });
  const ledger = new QuotaLedger();
  ledger.recordQuotaReport("codex_cli", { source: "fixture", windows: [{ id: "five_hour", label: "s", usedPercent: 0 }, { id: "week", label: "w", usedPercent: 0 }] });
  const service = new AgentTaskService({ store, registry, ledger, locks: new LockManager(), dispatcher, adapters: [adapter], mode, apiUrl: "http://127.0.0.1:1", worktreeRoot: join(dir, "worktrees"), tickMs: 60000, workspace: { alive: async () => false } });
  await service.init(); services.push(service);
  const spec: TaskSpec = { goal: "Write profile.json", workspace,
    criteria: [{ id: "file", description: "profile.json exists", checkIndexes: [0], review: "machine" }],
    checks: [{ type: "file_contains", path: "profile.json", text: "ok" }],
    retry: { maxAttempts: 4, sameFailureLimit: 5, delayMs: 10, maxDelayMs: 20 }, budget: { wallMinutes: 5, subscriptionRuns: 20 } };
  return { service, registry, spec, agent: registry.mcpClient("test"), owner: registry.owner("test"), calls: () => calls };
}
async function until(service: AgentTaskService, id: string, predicate: (task: any) => boolean, timeout = 7000) {
  const start = Date.now();
  for (;;) {
    service.kick(); await service.settle(); const task = service.get(id)!;
    if (predicate(task)) return task;
    if (Date.now() - start > timeout) throw new Error(`stuck: ${task.state}: ${task.reason}`);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

describe("simplification step 1 (owner, 30.11.2026): links fail loudly instead of rescuing", () => {
  it("the limits: two runs on one approach, one approach, an owner's extra attempt still counts", () => {
    expect(simplePolicy({})).toBe(true);
    expect(attemptLimit({ retry: { maxAttempts: 4 } }, 0, {})).toBe(SIMPLE_MAX_ATTEMPTS);
    expect(attemptLimit({ retry: { maxAttempts: 1 } }, 0, {})).toBe(1);
    expect(attemptLimit({ retry: { maxAttempts: 5 } }, 1, {})).toBe(3);
    expect(strategyLimit({}, 4, {})).toBe(1);
    expect(strategyLimit({ retry: { maxStrategies: 3 } }, 4, {})).toBe(3);
    expect(attemptLimit({ retry: { maxAttempts: 4 } }, 0, { SNARK_SIMPLE: "0" })).toBe(4);
    expect(strategyLimit({}, 4, { SNARK_SIMPLE: "0" })).toBe(4);
  });

  it("a task the check keeps turning back fails after two runs, without climbing the ladder", async () => {
    const f = await fixture();
    const { task } = await f.service.submit(f.owner, f.spec);
    const done = await until(f.service, task.id, t => t.state === "failed");
    expect(f.calls()).toBe(2);
    expect(done.reviews?.some((r: any) => r.decision === "change_approach" && /approach-2/.test(r.nextStep ?? ""))).toBe(false);
    expect(done.ladder).toBeUndefined();
  });

  it("step 2: an agent's own task gets no smart model and stops at once; the owner's task runs on it", async () => {
    const f = await fixture();
    const { task } = await f.service.submit(f.agent, f.spec);
    const done = await until(f.service, task.id, t => t.state === "failed");
    expect(f.calls()).toBe(0);
    expect(done.reason).toMatch(/работа агента, а не владельца/);
    expect(f.service.ownerWork(done)).toBe(false);
    const { task: owners } = await f.service.submit(f.owner, { ...f.spec, goal: "Owner's own" });
    expect(f.service.ownerWork(owners)).toBe(true);
    expect(f.service.rank(owners).find(c => c.executorId === "codex_cli")?.suitable).toBe(true);
  });

  it("an agent's goal the owner kept counts as his; other agents' goals do not", () => {
    expect(isOwnerGoal({ source: "agent", createdBy: "mcp:local-agent-mode" })).toBe(false);
    expect(isOwnerGoal({ source: "agent", createdBy: "mcp:local-agent-mode", ownerAdopted: { at: "2026-11-30T20:00:00Z" } })).toBe(true);
    expect(isOwnerGoal({ source: "workshop", createdBy: "owner" })).toBe(true);
    expect(isOwnerGoal({ source: "chatgpt", createdBy: "mcp:snarkbridge-chatgpt" })).toBe(false);
  });

  it("an agent's running task may not hand its work to a sub-task; the owner's chain and a goal step may", async () => {
    const f = await fixture(); f.service.close();
    const { task: own } = await f.service.submit(f.agent, f.spec);
    await expect(f.service.submit(f.registry.taskAgent(own.id, "fixture"), { ...f.spec, goal: "Do it for me" })).rejects.toThrow(/только в работе владельца/);
    const { task: owners } = await f.service.submit(f.owner, { ...f.spec, goal: "Owner's request" });
    const { task: child } = await f.service.submit(f.registry.taskAgent(owners.id, "fixture"), { ...f.spec, goal: "A part of the owner's request" });
    expect(child.chain.parentTaskId).toBe(owners.id);
  });
});
