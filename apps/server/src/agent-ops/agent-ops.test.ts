import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, beforeAll, afterAll, vi } from "vitest";
import { AgentRegistry } from "./agents";
import { assessOwnerActivity, type ActivitySample } from "./activity";

import { defaultComputerModeState, effectiveComputerMode, ownerClock, ruleMatches, type ComputerModeState } from "./computer-mode";
import { claudeAllowedTools, type ExecutorAdapter, type ExecutorOutcome, type ExecutorProfile, type ExecutorRunContext } from "./executors";
import { LockManager, lockKeysOverlap, workspaceLockKey } from "./locks";
import { QuotaLedger } from "./quota-ledger";
import { ResourceDispatcher, type Telemetry } from "./resources";
import { rankExecutors } from "./router";
import { AgentOpsStore } from "./store";
import { AgentOpsError, AgentTaskService } from "./tasks";
import type { AgentPolicy, TaskSpec } from "./types";
import { codexAgentExecArgs } from "../services/codex-cli";
// 30.11.2026: these tests pin the legacy behaviour (approach ladder, several Acceptor returns, agents
// delegating to themselves), still in the code behind SNARK_SIMPLE=0. The default simple policy: simple-policy.test.ts.
beforeAll(() => { process.env.SNARK_SIMPLE = "0"; });
afterAll(() => { delete process.env.SNARK_SIMPLE; });

const GiB = 1024;
const telemetry = (usedMiB = 2 * GiB, totalMiB = 16 * GiB): Telemetry => ({
  gpu: { name: "RTX", totalMiB, usedMiB, freeMiB: totalMiB - usedMiB, utilizationPercent: 5 },
  memory: { totalMiB: 64 * GiB, usedMiB: 16 * GiB, freeMiB: 48 * GiB }, cpuCount: 16, capturedAt: new Date().toISOString()
});

describe("computer mode", () => {
  it("reads the clock in Europe/Moscow regardless of the host zone", () => {
    // 2026-10-29 21:30 UTC is Friday 00:30 in Moscow (UTC+3).
    expect(ownerClock(new Date("2026-10-29T21:30:00Z"))).toMatchObject({ day: 5, minutes: 30 });
  });

  it("defaults to the conservative background mode without a schedule", () => {
    expect(effectiveComputerMode(defaultComputerModeState(), new Date("2026-10-30T02:00:00Z"))).toMatchObject({ mode: "background", source: "default" });
  });

  it("applies schedule windows across midnight and lets manual mode win", () => {
    const state: ComputerModeState = { ...defaultComputerModeState(), schedule: [
      { id: "night", days: [4], from: "23:00", to: "07:00", mode: "free" },
      { id: "day", days: [1, 2, 3, 4, 5], from: "10:00", to: "19:00", mode: "owner_busy" }
    ] };
    expect(ruleMatches(state.schedule[0], { day: 5, minutes: 6 * 60 })).toBe(true);
    // Friday 03:00 MSK = Friday 00:00 UTC: inside Thursday's night window.
    expect(effectiveComputerMode(state, new Date("2026-10-30T00:00:00Z"))).toMatchObject({ mode: "free", source: "schedule", ruleId: "night" });
    // Thursday 12:00 MSK = 09:00 UTC.
    expect(effectiveComputerMode(state, new Date("2026-10-29T09:00:00Z"))).toMatchObject({ mode: "owner_busy", source: "schedule" });
    // Friday 08:00 MSK: no window -> background, never "night means free".
    expect(effectiveComputerMode(state, new Date("2026-10-30T05:00:00Z"))).toMatchObject({ mode: "background", source: "default" });
    const manual = { ...state, manual: { mode: "owner_busy" as const, setAt: "2026-10-29T00:00:00Z", by: "owner", until: "2026-10-30T01:00:00Z" } };
    expect(effectiveComputerMode(manual, new Date("2026-10-30T00:00:00Z"))).toMatchObject({ mode: "owner_busy", source: "manual" });
    expect(effectiveComputerMode(manual, new Date("2026-10-30T01:30:00Z"))).toMatchObject({ mode: "free", source: "schedule" });
  });
});

describe("resource dispatcher", () => {
  const modeOf = (mode: "owner_busy" | "background" | "free") => async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode, setAt: "", by: "t" } });

  it("reports actual resource lease lifecycle with the requesting agent, model and task", async () => {
    const dispatcher = new ResourceDispatcher({ telemetry: async () => telemetry(), mode: modeOf("free"), ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }) });
    const request = { holder: "inline:run", taskId: "t-example", agentId: "buzha", purpose: "extract document", class: "light" as const, origin: "agent" as const, runtimeId: "ollama", modelId: "qwen3:8b", vramMiB: GiB, ramMiB: 512 };
    await dispatcher.preview(request);
    expect(dispatcher.recentEvents()).toEqual([]);
    const decision = await dispatcher.acquire(request);
    expect(decision.granted).toBe(true);
    if (!decision.granted) throw Error("test admission failed");
    expect(dispatcher.recentEvents()[0]).toMatchObject({ kind: "acquired", lease: { taskId: "t-example", agentId: "buzha", modelId: "qwen3:8b", purpose: "extract document" } });
    dispatcher.release(decision.lease.id);
    expect(dispatcher.list()).toHaveLength(0);
    expect(dispatcher.recentEvents().map(e => e.kind)).toEqual(["released","acquired"]);
    dispatcher.release(decision.lease.id);
    expect(dispatcher.recentEvents()).toHaveLength(2);
    const copy = dispatcher.recentEvents();copy[0].lease.purpose="changed";
    expect(dispatcher.recentEvents()[0].lease.purpose).toBe("extract document");
  });

  it("never lets two agents count the same free VRAM", async () => {
    const dispatcher = new ResourceDispatcher({ telemetry: async () => telemetry(2 * GiB), mode: modeOf("free"), ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }) });
    const request = { agentId: "a", purpose: "p", class: "light" as const, origin: "agent" as const, vramMiB: 9 * GiB };
    const [first, second] = await Promise.all([dispatcher.acquire({ ...request, holder: "one" }), dispatcher.acquire({ ...request, holder: "two" })]);
    expect([first.granted, second.granted].sort()).toEqual([false, true]);
    const denied = [first, second].find(decision => !decision.granted);
    expect(denied && !denied.granted && denied.reason).toMatch(/VRAM/);
  });

  it("keeps heavy agent work out while the owner needs the computer, but lets the owner run", async () => {
    const dispatcher = new ResourceDispatcher({ telemetry: async () => telemetry(), mode: modeOf("owner_busy"), ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }) });
    const agent = await dispatcher.acquire({ holder: "t", agentId: "a", purpose: "flux", class: "heavy", origin: "agent", vramMiB: 4 * GiB });
    expect(agent).toMatchObject({ granted: false, waitFor: "window" });
    const owner = await dispatcher.acquire({ holder: "o", agentId: "owner", purpose: "flux", class: "heavy", origin: "owner", vramMiB: 4 * GiB });
    expect(owner.granted).toBe(true);
  });

  it("holds heavy agent work when the computer is measurably busy, even in the free night window", async () => {
    const busy = async () => ({ busy: true, confidence: "measured" as const, reasons: ["Идёт рендер After Effects (aerender) (pid 1)."], signals: [] });
    const night = new ResourceDispatcher({ telemetry: async () => telemetry(), mode: modeOf("free"), ownerActivity: busy });
    const decision = await night.acquire({ holder: "t", agentId: "a", purpose: "x", class: "heavy", origin: "agent", vramMiB: GiB });
    expect(decision).toMatchObject({ granted: false, waitFor: "window" });
    expect(!decision.granted && decision.reason).toMatch(/Окно «Компьютер свободен», но компьютер занят: Идёт рендер/);
    // The owner's own interactive request is not held back by this signal.
    expect((await night.acquire({ holder: "o", agentId: "owner", purpose: "x", class: "heavy", origin: "owner", vramMiB: GiB })).granted).toBe(true);
    // Unknown load: conservative in background, allowed in the window the owner declared free.
    const unknown = async () => ({ busy: true, confidence: "unknown" as const, reasons: ["Нагрузку определить нельзя."], signals: [] });
    expect(await new ResourceDispatcher({ telemetry: async () => telemetry(), mode: modeOf("background"), ownerActivity: unknown }).acquire({ holder: "u", agentId: "a", purpose: "x", class: "heavy", origin: "agent", vramMiB: GiB })).toMatchObject({ granted: false, waitFor: "window" });
    expect((await new ResourceDispatcher({ telemetry: async () => telemetry(), mode: modeOf("free"), ownerActivity: unknown }).acquire({ holder: "u", agentId: "a", purpose: "x", class: "heavy", origin: "agent", vramMiB: GiB })).granted).toBe(true);
  });

  it("yields to a direct owner order only between stages and preserves physical resource checks", async () => {
    let now = 1_000_000;
    const dispatcher = new ResourceDispatcher({ telemetry: async () => telemetry(), mode: modeOf("free"), now: () => now, ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }) });
    const background = { holder: "background-job", agentId: "a", purpose: "background render", class: "heavy" as const, origin: "agent" as const, vramMiB: 4 * GiB };
    const owner = { ...background, holder: "owner-order", agentId: "owner", purpose: "H3", origin: "owner" as const };
    const first = await dispatcher.acquire(background);
    if (!first.granted) throw new Error(first.reason);
    const denied = await dispatcher.acquire(owner);
    expect(denied).toMatchObject({ granted: false, waitFor: "resources" });
    expect(!denied.granted && denied.reason).toContain("background-job");
    dispatcher.requestOwnerTurn(owner.holder, owner.purpose);
    expect(await dispatcher.continueLease(first.lease.id)).toMatchObject({ allowed: false });
    expect(dispatcher.get(first.lease.id)?.state).toBe("active");
    dispatcher.release(first.lease.id);
    expect(await dispatcher.acquire({ ...background, holder: "new-background" })).toMatchObject({ granted: false, waitFor: "resources" });
    const admitted = await dispatcher.acquire(owner);
    if (!admitted.granted) throw new Error(admitted.reason);
    dispatcher.release(admitted.lease.id);
    expect(await dispatcher.acquire({ ...owner, vramMiB: 32 * GiB })).toMatchObject({ granted: false, waitFor: "resources" });
    const next = await dispatcher.acquire(background);
    expect(next.granted).toBe(true);
    if (next.granted) dispatcher.release(next.lease.id);
  });

  it("expires a stale yield request without terminating another lease", async () => {
    let now = 1_000_000;
    const dispatcher = new ResourceDispatcher({ telemetry: async () => telemetry(), mode: modeOf("free"), now: () => now, ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }) });
    const first = await dispatcher.acquire({ holder: "background", agentId: "a", purpose: "render", class: "heavy", origin: "agent", vramMiB: GiB });
    if (!first.granted) throw new Error(first.reason);
    dispatcher.requestOwnerTurn("owner", "direct");
    expect((await dispatcher.continueLease(first.lease.id)).allowed).toBe(false);
    now += 46_000;
    expect((await dispatcher.continueLease(first.lease.id)).allowed).toBe(true);
    expect(dispatcher.get(first.lease.id)).toBeDefined();
  });

  it("does not turn inherited owner resource priority into runtime-confirmation authority", async () => {
    const dispatcher = new ResourceDispatcher({ telemetry: async () => telemetry(), mode: modeOf("owner_busy"), ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }), runtimeAdmission: async () => ({ allowed: true, requiresConfirmation: true, summary: "Runtime conflict needs confirmation", blockers: [], warnings: ["conflict"] }) });
    const request = { holder: "direct", agentId: "task:child", purpose: "direct order", class: "heavy" as const, origin: "owner" as const, runtimeId: "test", vramMiB: GiB };
    expect(await dispatcher.acquire({ ...request, requiresExplicitRuntimeConfirmation: true })).toMatchObject({ granted: false, reason: "Runtime conflict needs confirmation" });
    expect(dispatcher.list()).toHaveLength(0);
  });

  it("previews a decision without reserving", async () => {
    const dispatcher = new ResourceDispatcher({ telemetry: async () => telemetry(), mode: modeOf("free"), ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }) });
    expect((await dispatcher.preview({ holder: "p", agentId: "a", purpose: "x", class: "heavy", origin: "agent", vramMiB: GiB })).granted).toBe(true);
    expect(dispatcher.list()).toHaveLength(0);
  });

  it("uses the guarded runtime's resident RAM in both preview and lease admission", async () => {
    const dispatcher = new ResourceDispatcher({
      telemetry: async () => ({ ...telemetry(), memory: { totalMiB: 32 * GiB, usedMiB: 26 * GiB, freeMiB: 6 * GiB } }),
      mode: modeOf("free"),
      ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }),
      guardedRamBudget: runtimeId => runtimeId === "qwen4",
      runtimeAdmission: async () => ({ allowed: true, requiresConfirmation: false, summary: "", blockers: [], warnings: [], residentRamMiB: 11 * GiB })
    });
    const request = { holder: "p", agentId: "a", purpose: "text", class: "heavy", origin: "agent", runtimeId: "qwen4", vramMiB: GiB, ramMiB: 12 * GiB } as const;

    expect(await dispatcher.preview(request)).toMatchObject({ granted: true, estimate: { ramMiB: GiB } });
    expect(await dispatcher.acquire(request)).toMatchObject({ granted: true, lease: { ramMiB: GiB } });
  });

  it("denies both preview and acquisition when runtime admission fails", async () => {
    const dispatcher = new ResourceDispatcher({
      telemetry: async () => telemetry(),
      mode: modeOf("free"),
      ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }),
      runtimeAdmission: async () => { throw new Error("admission offline"); }
    });
    const request = { holder: "p", agentId: "a", purpose: "text", class: "heavy", origin: "agent", runtimeId: "qwen4", vramMiB: GiB } as const;

    expect(await dispatcher.preview(request)).toMatchObject({ granted: false, waitFor: "resources", reason: expect.stringContaining("admission offline") });
    expect(await dispatcher.acquire(request)).toMatchObject({ granted: false, waitFor: "resources", reason: "admission offline" });
    expect(dispatcher.list()).toHaveLength(0);
  });

  it("verifies an expired lease before freeing it and learns from measured peaks", async () => {
    let now = 1_000_000;
    let alive = true;
    const dispatcher = new ResourceDispatcher({ telemetry: async () => telemetry(), mode: modeOf("free"), ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }), now: () => now, stillActive: async () => alive, declaredVramMiB: () => 10 * GiB });
    const decision = await dispatcher.acquire({ holder: "t", agentId: "a", purpose: "x", class: "heavy", origin: "agent", runtimeId: "flux3", ttlMs: 1000 });
    expect(decision.granted && decision.lease.estimateSource).toBe("declared");
    now += 5000;
    await dispatcher.expireStale();
    expect(dispatcher.list()).toHaveLength(1);
    dispatcher.observe(telemetry(2 * GiB + 6 * GiB));
    alive = false;
    now += 5000;
    await dispatcher.expireStale();
    expect(dispatcher.list()).toHaveLength(0);
    const again = await dispatcher.acquire({ holder: "t2", agentId: "a", purpose: "x", class: "heavy", origin: "agent", runtimeId: "flux3" });
    expect(again.granted).toBe(true);
    // Expired-unverified releases do not record a measurement; an explicit release does.
    if (again.granted) { dispatcher.observe(telemetry(2 * GiB + 7 * GiB)); dispatcher.release(again.lease.id); }
    const third = await dispatcher.acquire({ holder: "t3", agentId: "a", purpose: "x", class: "heavy", origin: "agent", runtimeId: "flux3" });
    expect(third.granted && third.lease.estimateSource).toBe("measured");
    expect(third.granted && third.lease.vramMiB).toBe(Math.round(7 * GiB * 1.15));
  });
});

describe("quota ledger", () => {
  it("separates quota, rate limits and auth; expires limits and stale reports", () => {
    let now = Date.parse("2026-10-29T10:00:00Z");
    const ledger = new QuotaLedger({ now: () => now });
    ledger.limits.subscriptionUsageCapPercent = {}; // Legacy quota-state test, not the cap policy.
    expect(ledger.view("codex_cli").quota.state).toBe("unknown");
    ledger.recordFailure("codex_cli", { class: "quota_exhausted", message: "limit", resetsAt: "2026-10-29T12:00:00Z", source: "test" });
    expect(ledger.availability("codex_cli", "subscription")).toMatchObject({ usable: false, retryAt: "2026-10-29T12:00:00Z" });
    ledger.recordFailure("claude_code", { class: "auth", message: "not logged in", source: "test" });
    expect(ledger.availability("claude_code", "subscription")).toMatchObject({ usable: false, permanent: true });
    now = Date.parse("2026-10-29T12:00:01Z");
    expect(ledger.availability("codex_cli", "subscription").usable).toBe(true);
    ledger.recordQuotaReport("codex_cli", { usedPercent: 40, source: "session" });
    expect(ledger.view("codex_cli").quota.state).toBe("reported");
    now += 31 * 60_000;
    expect(ledger.view("codex_cli")).toMatchObject({ quota: { state: "unknown" }, quotaStale: true });
  });

  it("caps concurrent subscription runs across executors and chat turns", () => {
    const ledger = new QuotaLedger();
    ledger.limits.maxConcurrentSubscriptionRuns = 2;
    ledger.registerExternalActivity("claude_code", () => 1);
    ledger.begin("codex_cli");
    expect(ledger.availability("claude_code", "subscription")).toMatchObject({ usable: false });
    expect(ledger.availability("local_route", "local").usable).toBe(true);
  });
});

describe("locks", () => {
  it("treats nested paths as conflicting and is all-or-nothing", () => {
    expect(lockKeysOverlap(workspaceLockKey("C:/repo"), workspaceLockKey("C:/repo/sub"))).toBe(true);
    expect(lockKeysOverlap(workspaceLockKey("C:/repo"), workspaceLockKey("C:/repo2"))).toBe(false);
    const locks = new LockManager();
    expect(locks.tryAcquire([workspaceLockKey("C:/repo")], { taskId: "a", agentId: "x" }).ok).toBe(true);
    const second = locks.tryAcquire(["service:git", workspaceLockKey("C:/repo/sub")], { taskId: "b", agentId: "y" });
    expect(second.ok).toBe(false);
    expect(locks.list().some(lock => lock.key === "service:git")).toBe(false);
  });

  it("keeps locks of a crashed owner as suspect instead of granting a second owner", () => {
    const first = new LockManager();
    first.tryAcquire([workspaceLockKey("C:/repo")], { taskId: "a", agentId: "x" });
    const restarted = new LockManager();
    restarted.restore({ locks: first.list(), fencing: 1 });
    const attempt = restarted.tryAcquire([workspaceLockKey("C:/repo")], { taskId: "b", agentId: "y" });
    expect(attempt.ok).toBe(false);
    expect(!attempt.ok && attempt.conflicts[0].state).toBe("suspect");
  });
});

const policy: AgentPolicy = { id: "agent", level: 3, allowedExecutors: ["local_route", "codex_cli", "claude_code"], maxDelegationDepth: 3, chainBudget: { tasks: 8, wallMinutes: 180, subscriptionRuns: 6 }, workspaceRoots: [], maxPriority: 70, canSetComputerMode: false, canUseHeavyGpu: true, dailyTaskLimit: 30 };

class FakeExecutor implements ExecutorAdapter {
  runs = 0;
  active = 0;
  maxActive = 0;
  probeResult = { installed: true, authenticated: true as boolean | null };
  next: Array<(context: ExecutorRunContext) => Promise<ExecutorOutcome>> = [];
  constructor(readonly id: string, readonly label: string, readonly profile: ExecutorProfile, private readonly heavy = false) {}
  async probe() { return { ...this.probeResult, checkedAt: new Date().toISOString(), source: "fake", runtimeId: this.heavy ? "ollama" : undefined }; }
  resourceRequest() { return this.heavy ? { class: "heavy" as const, runtimeId: "ollama", vramMiB: 6 * GiB } : { class: "light" as const, cpuSlots: 1 }; }
  async run(context: ExecutorRunContext): Promise<ExecutorOutcome> {
    this.runs += 1; this.active += 1; this.maxActive = Math.max(this.maxActive, this.active);
    try {
      const step = this.next.shift();
      if (step) return await step(context);
      if (context.workdir) await writeFile(join(context.workdir, "result.txt"), `done by ${this.id}`, "utf8");
      return { ok: true, message: "ok", summary: `${this.id} finished` };
    } finally { this.active -= 1; }
  }
}

const profile = (tier: "local" | "subscription", order: number, kinds: ExecutorProfile["kinds"], edits: boolean): ExecutorProfile =>
  ({ kinds, editsFiles: edits, shell: edits, maxContextTokens: tier === "local" ? 8192 : 200_000, quality: tier === "local" ? "normal" : "high", pause: tier === "local" ? "stage_boundary" : "none", costTier: tier, order });

describe("executor routing", () => {
  const adapters = [
    new FakeExecutor("local_route", "local", profile("local", 0, ["text", "analysis"], false), true),
    new FakeExecutor("codex_cli", "codex", profile("subscription", 1, ["code_edit", "text", "analysis"], true)),
    new FakeExecutor("claude_code", "claude", profile("subscription", 2, ["code_edit", "text", "analysis"], true))
  ];
  const probes = new Map(adapters.map(adapter => [adapter.id, { installed: true, authenticated: true, checkedAt: "", source: "" }]));
  it("does not pick the free local model for code edits", () => {
    const ranked = rankExecutors({ spec: { goal: "fix the bug", workspace: "C:/repo", checks: [{ type: "command", command: "node" }] }, policy, adapters, probes });
    expect(ranked[0].executorId).toBe("codex_cli");
    expect(ranked.find(candidate => candidate.executorId === "local_route")?.suitable).toBe(false);
  });
  it("prefers the local model for a plain text task that fits", () => {
    expect(rankExecutors({ spec: { goal: "summarize this paragraph" }, policy, adapters, probes })[0].executorId).toBe("local_route");
  });
  it("skips local when the quality required is higher than it offers", () => {
    expect(rankExecutors({ spec: { goal: "write an essay", requirements: { quality: "high" } }, policy, adapters, probes })[0].executorId).toBe("codex_cli");
  });
});

describe("delegated task queue", () => {
  const directories: string[] = [];
  const services: AgentTaskService[] = [];
  afterEach(async () => {
    for (const service of services.splice(0)) { await service.drain(); service.close(); }
    for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function setup(options: { mode?: "owner_busy" | "background" | "free"; directory?: string; alive?: boolean; ledger?: QuotaLedger; adapters?: FakeExecutor[]; locks?: LockManager; clock?: { now: number }; onOwnerWait?: (task: import("./types").AgentTask) => void } = {}) {
    const directory = options.directory ?? await mkdtemp(join(tmpdir(), "agent-ops-"));
    if (!options.directory) directories.push(directory);
    const workspace = join(directory, "sandbox", "project");
    await mkdir(workspace, { recursive: true });
    const store = new AgentOpsStore(join(directory, "data"));
    const modeState = { ...defaultComputerModeState(), manual: options.mode ? { mode: options.mode, setAt: "", by: "t" } : undefined };
    const mode = async () => effectiveComputerMode(modeState);
    const adapters = options.adapters ?? [
      new FakeExecutor("local_route", "local", profile("local", 0, ["text", "analysis"], false), true),
      new FakeExecutor("codex_cli", "codex", profile("subscription", 1, ["code_edit", "text", "analysis"], true)),
      new FakeExecutor("claude_code", "claude", profile("subscription", 2, ["code_edit", "text", "analysis"], true))
    ];
    let tasksRef: AgentTaskService | undefined;
    const dispatcher = new ResourceDispatcher({ telemetry: async () => telemetry(), mode, ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }),
      stillActive: async lease => { const task = tasksRef?.get(lease.holder); return Boolean(task && task.state === "running"); } });
    const registry = new AgentRegistry([join(directory, "sandbox")], { secret: Buffer.alloc(32, 7) });
    const ledger = options.ledger ?? new QuotaLedger();
    // Legacy routing fixtures intentionally test scheduling independently of the new subscription cap.
    ledger.limits.subscriptionUsageCapPercent = {};
    const locks = options.locks ?? new LockManager();
    const service = new AgentTaskService({ store, registry, ledger, locks, dispatcher, adapters, mode, apiUrl: "http://127.0.0.1:1", worktreeRoot: join(directory, "worktrees"), tickMs: 60_000, onOwnerWait: options.onOwnerWait,
      ...(options.clock ? { now: () => options.clock!.now } : {}),
      workspace: options.alive === undefined ? undefined : { alive: async () => options.alive! } });
    tasksRef = service;
    await service.init();
    services.push(service);
    const agent = registry.mcpClient("fresh-test-agent");
    return { directory, workspace, service, adapters, agent, registry, ledger, locks, modeState, dispatcher, store };
  }

  async function until(service: AgentTaskService, id: string, states: string[], timeoutMs = 5000) {
    const started = Date.now();
    for (;;) {
      service.kick();
      await service.settle();
      const task = service.get(id)!;
      if (states.includes(task.state)) return task;
      if (Date.now() - started > timeoutMs) throw new Error(`task ${id} stuck in ${task.state}: ${task.reason}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }

  const codeTask = (workspace: string, extra: Partial<TaskSpec> = {}): TaskSpec => ({
    goal: "Create result.txt", workspace, checks: [{ type: "file_contains", path: "result.txt", text: "done by" }], idempotencyKey: undefined, ...extra
  });

  it("routes a code task to Codex, checks files itself and reports verified", async () => {
    const { service, workspace, agent, adapters } = await setup();
    const { task } = await service.submit(agent, codeTask(workspace));
    const done = await until(service, task.id, ["verified", "failed", "blocked"]);
    expect(done.state).toBe("verified");
    expect(done.executor).toBe("codex_cli");
    expect(done.result?.changedFiles).toContain("result.txt");
    expect(done.result?.checks[0].ok).toBe(true);
    expect(adapters[1].runs).toBe(1);
  });

  it("keeps personal acceptance separate and owner-only, with a version-bound receipt", async () => {
    const { service, workspace, agent, registry } = await setup();
    const { task } = await service.submit(registry.owner(), codeTask(workspace));
    const done = await until(service, task.id, ["verified"]);
    await service.drain();
    const reviewId = done.reviews!.at(-1)!.id;
    expect(done.ownerReviewHistory).toBeUndefined();
    await expect(service.ownerReview(done.id, agent, { reviewId, decision: "accept" })).rejects.toMatchObject({ code: "OWNER_ONLY" });
    await expect(service.ownerReview(done.id, registry.owner(), { reviewId: "stale", decision: "accept" })).rejects.toMatchObject({ code: "BAD_STATE" });
    const accepted = await service.ownerReview(done.id, registry.owner(), { reviewId, decision: "accept" });
    expect(accepted.ownerReviewHistory).toMatchObject([{ reviewId, decision: "accept" }]);
    expect(accepted.state).toBe("verified");
    await service.ownerReview(done.id, registry.owner(), { reviewId, decision: "accept" });
    expect(accepted.ownerReviewHistory).toHaveLength(1);
  });

  it("returns a verified task for manual rework without losing history or resetting its budget", async () => {
    const { service, workspace, registry } = await setup();
    const { task } = await service.submit(registry.owner(), codeTask(workspace, { permissions: { network: false } }));
    const done = await until(service, task.id, ["verified"]);
    await service.drain();
    const reviewId = done.reviews!.at(-1)!.id, previousBudget = structuredClone(done.spec.budget);
    await expect(service.ownerReview(done.id, registry.owner(), { reviewId, decision: "rework", note: " " })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const returned = await service.ownerReview(done.id, registry.owner(), { reviewId, decision: "rework", note: "Change the layout" });
    expect(returned.id).toBe(done.id);
    expect(returned.state).toBe("paused");
    expect(returned.spec.dispatch).toBe("manual");
    expect(returned.spec.budget).toEqual(previousBudget);
    expect(returned.attempts).toHaveLength(1);
    expect(returned.ownerReviewHistory).toMatchObject([{ reviewId, decision: "rework", note: "Change the layout" }]);
    expect(service.handoffView(returned).prompt.text).toContain("Change the layout");
    await service.ownerReview(done.id, registry.owner(), { reviewId, decision: "rework", note: "Change the layout" });
    expect(returned.ownerReviewHistory).toHaveLength(1);
  });

  it("logs a shadow routing recommendation next to the real attempt without changing which executor runs (T06)", async () => {
    const { service, workspace, agent, adapters, store } = await setup();
    const { task } = await service.submit(agent, codeTask(workspace));
    const done = await until(service, task.id, ["verified", "failed", "blocked"]);
    // The shadow selector is an observer: the dispatcher still picks the executor exactly as it
    // did before T06 was wired in (same outcome as the "routes a code task to Codex" test above).
    expect(done.state).toBe("verified");
    expect(done.executor).toBe("codex_cli");
    expect(adapters[1].runs).toBe(1);
    const events = await store.readEvents(task.id);
    const shadow = events.find(event => event.type === "shadow_routing_recommendation");
    expect(shadow).toBeDefined();
    expect(shadow?.data?.actualExecutorId).toBe("codex_cli");
    expect(typeof shadow?.data?.agreesWithActual).toBe("boolean");
    expect(typeof shadow?.data?.kind).toBe("string");
  });

  it("continues when the executor only claims success and accepts only the repaired result", async () => {
    const { service, workspace, agent, adapters } = await setup();
    adapters[1].next.push(async () => ({ ok: true, message: "ok", summary: "All done, tests pass!" }));
    const { task } = await service.submit(agent, codeTask(workspace));
    const done = await until(service, task.id, ["verified", "failed"]);
    expect(done.state).toBe("verified");
    expect(done.attempts).toHaveLength(2);
    expect(done.reviews?.[0].decision).toBe("continue");
    expect(done.reviews?.at(-1)?.decision).toBe("accept");
  });

  it.each([false, true])("shares a receipt for parallel workspace submissions with the same key (allowDuplicate=%s)", async allowDuplicate => {
    const { service, workspace, agent } = await setup({ mode: "owner_busy" });
    const submit = () => service.submit(agent, codeTask(workspace, {
      idempotencyKey: "same-request", allowDuplicate, dispatch: "manual", handoff: { prompt: "Write result.txt" }
    }));
    const receipts = await Promise.all([submit(), submit(), submit()]);
    expect(new Set(receipts.map(row => row.task.id)).size).toBe(1);
    expect(receipts.filter(row => !row.deduplicated)).toHaveLength(1);
    expect(receipts[0].task.attempts).toHaveLength(0);
  });

  it("does not publish or schedule a workspace task until its first save completes", async () => {
    const { service, store, agent, workspace } = await setup({ mode: "free" });
    const save = store.saveTask.bind(store);
    let notify!: (id: string) => void, resume!: () => void;
    const started = new Promise<string>(resolve => { notify = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    vi.spyOn(store, "saveTask").mockImplementationOnce(async task => { notify(task.id); await gate; await save(task); });
    const spec = codeTask(workspace, { idempotencyKey: "first-write" });
    const first = service.submit(agent, spec);
    const id = await started;
    const again = service.submit(agent, spec);
    try {
      expect(service.get(id)).toBeUndefined();
      expect(service.list()).toHaveLength(0);
      await expect(service.submit(agent, { ...spec, idempotencyKey: "another" })).rejects.toMatchObject({ code: "DUPLICATE_TASK" });
      service.kick();
      await service.settle();
      expect(await store.loadTasks()).toHaveLength(0);
    } finally { resume(); await Promise.all([first, again]); }
    expect((await first).task.id).toBe(id);
    expect((await again).deduplicated).toBe(true);
    await service.cancel(id, agent);
  });

  it("does not keep an unsaved task or return it on a retry of the same key", async () => {
    const { service, workspace, agent, store } = await setup({ mode: "owner_busy" });
    const submit = () => service.submit(agent, codeTask(workspace, {
      idempotencyKey: "interrupted", dispatch: "manual", handoff: { prompt: "Write result.txt" }
    }));
    vi.spyOn(store, "saveTask").mockRejectedValueOnce(new Error("interrupted first write"));
    await expect(submit()).rejects.toThrow("interrupted first write");
    expect(service.list()).toHaveLength(0);
    const retry = await submit();
    expect(retry.deduplicated).toBe(false);
    expect((await store.loadTasks()).map(t => t.id)).toEqual([retry.task.id]);
  });

  it("keeps the same key independent for two agents", async () => {
    const { service, workspace, agent, registry } = await setup({ mode: "owner_busy" });
    const other = registry.mcpClient("other-test-agent");
    const spec = codeTask(workspace, {
      idempotencyKey: "per-agent", allowDuplicate: true, dispatch: "manual", handoff: { prompt: "Write result.txt" }
    });
    const [a, b] = await Promise.all([service.submit(agent, spec), service.submit(other, spec)]);
    expect(a.task.agentId).toBe(agent.id);
    expect(b.task.agentId).toBe(other.id);
    expect(a.task.id).not.toBe(b.task.id);
  });

  it("returns the same task for a repeated idempotency key and rejects a duplicate goal", async () => {
    const { service, workspace, agent } = await setup({ mode: "owner_busy" });
    const first = await service.submit(agent, codeTask(workspace, { idempotencyKey: "k1", executor: "local_route", requirements: { kind: "text" }, checks: [] }));
    const again = await service.submit(agent, codeTask(workspace, { idempotencyKey: "k1", executor: "local_route", requirements: { kind: "text" }, checks: [] }));
    expect(again.deduplicated).toBe(true);
    expect(again.task.id).toBe(first.task.id);
    await expect(service.submit(agent, codeTask(workspace, { requirements: { kind: "text" }, checks: [] }))).rejects.toMatchObject({ code: "DUPLICATE_TASK" });
  });

  it("never runs two tasks in one working copy at the same time", async () => {
    const { service, workspace, agent, adapters } = await setup();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    adapters[1].next.push(async context => { await gate; await writeFile(join(context.workdir!, "result.txt"), "done by first"); return { ok: true, message: "ok" }; });
    adapters[2].next.push(async context => { await writeFile(join(context.workdir!, "result.txt"), "done by second"); return { ok: true, message: "ok" }; });
    const first = await service.submit(agent, codeTask(workspace, { goal: "first edit" }));
    await until(service, first.task.id, ["running"]);
    const second = await service.submit(agent, codeTask(workspace, { goal: "second edit", executor: "claude_code" }));
    const waiting = await until(service, second.task.id, ["waiting_resources"]);
    expect(waiting.reason).toMatch(/Рабочая копия занята/);
    release();
    await until(service, first.task.id, ["verified"]);
    await until(service, second.task.id, ["verified"]);
    expect(adapters[1].maxActive + adapters[2].maxActive).toBe(2);
  });

  it("lets only one of two heavy GPU tasks run", async () => {
    const { service, agent, adapters } = await setup({ mode: "free" });
    let release!: () => void;
    adapters[0].next.push(() => new Promise(resolve => { release = () => resolve({ ok: true, message: "ok", summary: "a", artifactText: "a" }); }));
    const a = await service.submit(agent, { goal: "summarize text A", executor: "local_route" });
    await until(service, a.task.id, ["running"]);
    const b = await service.submit(agent, { goal: "summarize text B", executor: "local_route", allowedExecutors: ["local_route"] });
    const waiting = await until(service, b.task.id, ["waiting_resources", "waiting_executor"]);
    expect(waiting.reason).toMatch(/занят|Тяжёлый слот|параллельных/);
    expect(adapters[0].active).toBe(1);
    release();
    await until(service, a.task.id, ["awaiting_verification"]);
    await until(service, b.task.id, ["awaiting_verification"]);
    expect(adapters[0].maxActive).toBe(1);
  });

  it("authenticates direct-order priority rather than trusting the submitted spec", async () => {
    const { service, agent, registry, adapters } = await setup({ mode: "owner_busy" });
    const input = { goal: "background order", executor: "local_route", allowedExecutors: ["local_route"], resourceOrigin: "owner" } as TaskSpec;
    const background = (await service.submit(agent, input)).task;
    await until(service, background.id, ["waiting_window"]);
    expect(background.resourceOrigin).toBe("agent");
    await expect(service.prioritizeOwnerOrder(background.id, agent)).rejects.toMatchObject({ code: "OWNER_ONLY" });
    const direct = (await service.submit(registry.owner(), { goal: "owner order", executor: "local_route", allowedExecutors: ["local_route"] })).task;
    expect(direct.resourceOrigin).toBe("owner");
    await until(service, direct.id, ["running","awaiting_verification","verified"]);
    expect(adapters[0].runs).toBe(1);
    expect(background.state).toBe("waiting_window");
  });

  it("lets the owner promote a queued agent order and does not require a mode switch", async () => {
    const { service, agent, registry, adapters } = await setup({ mode: "owner_busy" });
    const task = (await service.submit(agent, { goal: "promote this order", executor: "local_route", allowedExecutors: ["local_route"] })).task;
    await until(service, task.id, ["waiting_window"]);
    expect(adapters[0].runs).toBe(0);
    await service.prioritizeOwnerOrder(task.id, registry.owner());
    expect(service.resourceOriginForTask(task.id)).toBe("owner");
    await until(service, task.id, ["running","awaiting_verification","verified"]);
    expect(adapters[0].runs).toBe(1);
  });

  it("keeps technical waits of direct owner orders in the dispatcher without notifying the owner", async () => {
    const notes: string[] = [];
    const { service, registry, dispatcher } = await setup({ mode: "free", onOwnerWait: task => notes.push(task.reason) });
    const blocker = await dispatcher.acquire({ holder: "other-render", agentId: "a", purpose: "GPU render", class: "heavy", origin: "agent", vramMiB: GiB });
    if (!blocker.granted) throw new Error(blocker.reason);
    const task = (await service.submit(registry.owner(), { goal: "owner needs GPU", executor: "local_route", allowedExecutors: ["local_route"] })).task;
    await until(service, task.id, ["waiting_resources"]);
    expect(notes).toHaveLength(0);
    expect(service.get(task.id)?.reason).toContain("other-render");
    service.kick(); await service.settle();
    expect(notes).toHaveLength(0);
    dispatcher.release(blocker.lease.id);
    await until(service, task.id, ["running","awaiting_verification","verified"]);
  });

  it("stops handing out heavy stages when the owner needs the computer", async () => {
    const { service, agent, modeState, adapters } = await setup({ mode: "owner_busy" });
    const heavy = await service.submit(agent, { goal: "summarize the report", executor: "local_route", allowedExecutors: ["local_route"] });
    const waiting = await until(service, heavy.task.id, ["waiting_window"]);
    expect(waiting.reason).toMatch(/Компьютер нужен мне/);
    expect(adapters[0].runs).toBe(0);
    modeState.manual = { mode: "free", setAt: "", by: "owner" };
    await until(service, heavy.task.id, ["awaiting_verification"]);
  });

  it("falls back to Claude after a Codex quota limit without running the work twice", async () => {
    const { service, workspace, agent, adapters, ledger } = await setup();
    adapters[1].next.push(async () => ({ ok: false, failureClass: "quota_exhausted", message: "You've hit your usage limit", resetsAt: new Date(Date.now() + 3_600_000).toISOString() }));
    const { task } = await service.submit(agent, codeTask(workspace));
    const done = await until(service, task.id, ["verified", "failed", "blocked"]);
    expect(done.state).toBe("verified");
    expect(done.attempts.map(attempt => [attempt.executor, attempt.outcome])).toEqual([["codex_cli", "failed"], ["claude_code", "succeeded"]]);
    expect(await readFile(join(workspace, "result.txt"), "utf8")).toBe("done by claude_code");
    expect(ledger.view("codex_cli").quota.state).toBe("exhausted");
  });

  it("continues from partial changes with another executor instead of asking the owner (D-03)", async () => {
    const { service, workspace, agent, adapters } = await setup();
    adapters[1].next.push(async context => { await writeFile(join(context.workdir!, "half.txt"), "partial"); return { ok: false, failureClass: "quota_exhausted", message: "limit" }; });
    const { task } = await service.submit(agent, codeTask(workspace));
    const done = await until(service, task.id, ["blocked", "verified", "failed"]);
    expect(done.state).toBe("verified");
    expect(done.executor).toBe("claude_code");
    expect(done.spec.onPartial).toBe("continue");
    expect(await readFile(join(workspace, "half.txt"), "utf8")).toBe("partial");
  });

  it("keeps partial changes for the delegator only when it asked for onPartial: block", async () => {
    const { service, workspace, agent, adapters } = await setup();
    adapters[1].next.push(async context => { await writeFile(join(context.workdir!, "half.txt"), "partial"); return { ok: false, failureClass: "quota_exhausted", message: "limit" }; });
    const { task } = await service.submit(agent, { ...codeTask(workspace), onPartial: "block" });
    const blocked = await until(service, task.id, ["blocked", "verified"]);
    expect(blocked.state).toBe("blocked");
    expect(blocked.ownerReason).toBe("owner_decision");
    expect(blocked.reason).toMatch(/частичных изменений/);
    expect(adapters[2].runs).toBe(0);
    await service.resolve(task.id, agent, "continue");
    const done = await until(service, task.id, ["verified"]);
    expect(done.executor).toBe("claude_code");
    expect(done.ownerReason).toBeUndefined();
  });

  it("waits honestly when subscriptions are limited or require login", async () => {
    const { service, workspace, agent, ledger, adapters } = await setup();
    const later = new Date(Date.now() + 3_600_000).toISOString();
    ledger.recordFailure("codex_cli", { class: "quota_exhausted", message: "limit", resetsAt: later, source: "sim", simulated: true });
    ledger.recordFailure("claude_code", { class: "rate_limited", message: "429", resetsAt: later, source: "sim", simulated: true });
    const { task } = await service.submit(agent, codeTask(workspace));
    const waiting = await until(service, task.id, ["waiting_executor"]);
    expect(waiting.reason).toMatch(/лимит подписки исчерпан.*симуляция/);
    adapters[1].probeResult = { installed: false, authenticated: false };
    adapters[2].probeResult = { installed: true, authenticated: false };
    await service.refreshExecutorProbes(true);
    const barrier = await until(service, task.id, ["waiting_executor"]);
    expect(barrier.ownerReason).toBeUndefined();
    expect(barrier.reason).toMatch(/лимит|авторизац/);
    expect(adapters[1].runs + adapters[2].runs).toBe(0);
  });

  it("refuses cyclic delegation, too deep chains and exhausted chain budgets", async () => {
    const { service, workspace, agent, registry } = await setup({ mode: "owner_busy" });
    const root = await service.submit(agent, { goal: "root goal", workspace, executor: "local_route", requirements: { kind: "text" } });
    const child = registry.taskAgent(root.task.id, "child");
    await expect(service.submit(child, { goal: "root goal", workspace, requirements: { kind: "text" } })).rejects.toMatchObject({ code: "DELEGATION_CYCLE" });
    let parent = root.task;
    for (let depth = 2; depth <= 3; depth += 1) parent = (await service.submit(registry.taskAgent(parent.id, "c"), { goal: `level ${depth}`, workspace, requirements: { kind: "text" } })).task;
    await expect(service.submit(registry.taskAgent(parent.id, "c"), { goal: "level 4", workspace, requirements: { kind: "text" } })).rejects.toMatchObject({ code: "DELEGATION_TOO_DEEP" });
    for (let index = 0; index < 5; index += 1) await service.submit(registry.taskAgent(root.task.id, "c"), { goal: `sibling ${index}`, workspace, requirements: { kind: "text" } });
    await expect(service.submit(registry.taskAgent(root.task.id, "c"), { goal: "one too many", workspace, requirements: { kind: "text" } })).rejects.toMatchObject({ code: "CHAIN_BUDGET_EXCEEDED" });
  });

  it("refuses a workspace outside the agent's allowed roots", async () => {
    const { service, agent } = await setup();
    await expect(service.submit(agent, { goal: "x", workspace: tmpdir() })).rejects.toBeInstanceOf(AgentOpsError);
  });

  it("does not spend the execution budget while waiting for the window, keeps it across a restart, and honours an explicit deadline", async () => {
    const clock = { now: Date.parse("2026-10-29T21:00:00Z") };
    const first = await setup({ mode: "owner_busy", clock });
    const night = await first.service.submit(first.agent, { goal: "summarize at night", executor: "local_route", allowedExecutors: ["local_route"], budget: { wallMinutes: 5 } });
    const strict = await first.service.submit(first.agent, { goal: "summarize before 23:00", executor: "local_route", allowedExecutors: ["local_route"], deadline: "2026-10-29T23:00:00Z" });
    await until(first.service, night.task.id, ["waiting_window"]);
    clock.now += 5 * 3_600_000;
    await first.service.drain();
    first.service.close();
    // Restart five hours later, then the owner frees the computer.
    const second = await setup({ directory: first.directory, mode: "free", clock });
    const done = await until(second.service, night.task.id, ["awaiting_verification", "failed"]);
    expect(done.state).toBe("awaiting_verification");
    const usage = second.service.budgetUsage(done);
    expect(usage.waitingMinutes).toBeGreaterThanOrEqual(5 * 60);
    expect(usage.activeMinutesUsed).toBeLessThan(1);
    expect(usage.wallMinutesUsed).toBeGreaterThanOrEqual(5 * 60);
    const expired = await until(second.service, strict.task.id, ["failed", "blocked"]);
    expect(expired.reason).toMatch(/дедлайн/);
    expect(expired.attempts).toHaveLength(0);
  });

  it("refuses anonymous callers and hides other agents' tasks", async () => {
    const { service, workspace, agent, registry } = await setup({ mode: "owner_busy" });
    await expect(service.submit(registry.anonymous(), { goal: "x" })).rejects.toMatchObject({ code: "IDENTITY_REQUIRED" });
    const { task } = await service.submit(agent, { goal: "private summary", workspace, requirements: { kind: "text" }, executor: "local_route" });
    const stranger = registry.mcpClient("someone-else");
    expect(service.canRead(task, stranger)).toBe(false);
    expect(() => service.requireReadable(task.id, stranger)).toThrow(/принадлежит другому агенту/);
    expect(service.canRead(task, registry.owner())).toBe(true);
    await expect(service.cancel(task.id, stranger)).rejects.toMatchObject({ code: "NOT_OWNER" });
  });

  it("does not launch a child when its parent is cancelled during the first save", async () => {
    const { service, store, registry, workspace, adapters } = await setup();
    const owner = registry.owner();
    const parent = (await service.submit(owner, codeTask(workspace, { goal: "parent", dispatch: "manual" }))).task;
    const save = store.saveTask.bind(store);
    let notify!: (id: string) => void, resume!: () => void;
    const started = new Promise<string>(resolve => { notify = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    vi.spyOn(store, "saveTask").mockImplementationOnce(async task => { notify(task.id); await gate; await save(task); });
    const child = service.submit(owner, codeTask(workspace, { parentTaskId: parent.id }));
    const id = await started;
    try { await service.cancel(parent.id, owner); } finally { resume(); }
    await expect(child).rejects.toMatchObject({ code: "PARENT_CANCELLED" });
    await service.settle();
    expect(service.get(id)?.state).toBe("cancelled");
    expect(adapters.every(adapter => adapter.runs === 0)).toBe(true);
  });

  it.each([false, true])("keeps pending descendants of a cancelled task stopped after restart (nested=%s)", async nested => {
    const first = await setup();
    const owner = first.registry.owner();
    const manual = { dispatch: "manual" as const };
    const parent = (await first.service.submit(owner, codeTask(first.workspace, { goal: "parent", ...manual }))).task;
    const middle = nested ? (await first.service.submit(owner, codeTask(first.workspace, {
      goal: "middle", parentTaskId: parent.id, ...manual
    }))).task : parent;
    const child = (await first.service.submit(owner, codeTask(first.workspace, { parentTaskId: middle.id, ...manual }))).task;
    await first.service.drain();
    first.service.close();
    await first.store.saveTask({ ...parent, state: "cancelled", cancelRequestedAt: new Date().toISOString() });
    await first.store.saveTask({ ...child, state: "queued", spec: { ...child.spec, dispatch: undefined } });
    const restored = await setup({ directory: first.directory });
    await restored.service.settle();
    expect(restored.service.get(child.id)?.state).toBe("cancelled");
    expect(restored.service.get(middle.id)?.state).toBe("cancelled");
    expect((await restored.store.loadTasks()).find(item => item.id === child.id)?.state).toBe("cancelled");
    expect(restored.adapters.every(adapter => adapter.runs === 0)).toBe(true);
  });

  it("honours a saved cancellation before restoring a Jabberwock route", async () => {
    const first = await setup();
    let release!: () => void;
    first.adapters[1].next.push(() => new Promise(resolve => {
      release = () => resolve({ ok: false, message: "lost" });
    }));
    const { task } = await first.service.submit(first.agent, codeTask(first.workspace));
    await until(first.service, task.id, ["running"]);
    await first.service.drain();
    first.service.close();
    const interrupted = structuredClone(first.service.get(task.id)!);
    release();
    interrupted.executor = "jabberwock";
    interrupted.attempts.at(-1)!.executor = "jabberwock";
    interrupted.executorState = { jabberwock: { routeId: "saved-route" } };
    interrupted.cancelRequestedAt = new Date().toISOString();
    await first.store.saveTask(interrupted);

    const restored = await setup({ directory: first.directory, alive: false, locks: restoreLocks(first.locks) });
    expect(restored.service.get(task.id)?.state).toBe("cancelled");
    await restored.service.settle();
    expect(restored.service.get(task.id)?.attempts).toHaveLength(1);
    expect(restored.adapters.every(adapter => adapter.runs === 0)).toBe(true);
  });

  it("keeps the queue across a restart and never reruns a live or finished execution blindly", async () => {
    const first = await setup();
    let release!: () => void;
    first.adapters[1].next.push(context => new Promise(resolve => {
      context.onPid(424242);
      release = () => resolve({ ok: true, message: "late" });
    }));
    const running = await first.service.submit(first.agent, codeTask(first.workspace, { goal: "survive restart" }));
    await until(first.service, running.task.id, ["running"]);
    const queued = await first.service.submit(first.agent, { goal: "queued text", requirements: { kind: "text" }, executor: "local_route" });
    await first.service.drain();
    first.service.close();

    // Executor process still alive after the restart: wait for it, no second run.
    const alive = await setup({ directory: first.directory, alive: true, locks: restoreLocks(first.locks) });
    expect(alive.service.get(running.task.id)?.state).toBe("unknown_outcome");
    expect(["queued", "waiting_window", "waiting_resources", "running", "awaiting_verification"]).toContain(alive.service.get(queued.task.id)?.state);
    await alive.service.drain();
    alive.service.close();

    // The process is gone and it had written the file: the checks decide, nothing reruns.
    await writeFile(join(first.workspace, "result.txt"), "done by codex_cli");
    const dead = await setup({ directory: first.directory, alive: false, locks: restoreLocks(alive.locks) });
    const recovered = await until(dead.service, running.task.id, ["verified", "failed", "blocked"]);
    expect(recovered.state).toBe("verified");
    expect(recovered.reason).toMatch(/проверки прошли/);
    expect(dead.adapters[1].runs + dead.adapters[2].runs).toBe(0);
    release();
  });
});

describe("a start with interrupted work (27.12.2026: four silent minutes)", () => {
  it("does not wait for the checks of an interrupted task, and still checks it exactly once", async () => {
    const directory = await mkdtemp(join(tmpdir(), "slow-start-")), workspace = join(directory, "sandbox", "project");
    await mkdir(workspace, { recursive: true });
    const stages: Record<string, number> = {};
    const open = async (locks: LockManager) => {
      const store = new AgentOpsStore(join(directory, "data")), mode = async () => effectiveComputerMode(defaultComputerModeState());
      const executor = new FakeExecutor("codex_cli", "codex", profile("subscription", 1, ["code_edit", "text", "analysis"], true));
      const dispatcher = new ResourceDispatcher({ telemetry: async () => telemetry(), mode, ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }) });
      const registry = new AgentRegistry([join(directory, "sandbox")], { secret: Buffer.alloc(32, 7) }), ledger = new QuotaLedger(); ledger.limits.subscriptionUsageCapPercent = {};
      const service = new AgentTaskService({ store, registry, ledger, locks, dispatcher, adapters: [executor], mode, apiUrl: "http://127.0.0.1:1", worktreeRoot: join(directory, "worktrees"), tickMs: 60_000, workspace: { alive: async () => false }, onStartupStage: (name, ms) => { stages[name] = ms; } });
      return { service, executor, registry, store, locks };
    };
    const first = await open(new LockManager());
    await first.service.init();
    first.executor.next.push(context => new Promise(() => { context.onPid(424242); }));
    // The check itself takes two and a half seconds and counts its own runs.
    const { task } = await first.service.submit(first.registry.mcpClient("t"), { goal: "Долгая проверка", workspace, checks: [{ type: "command", command: "node", args: ["-e", "require('fs').appendFileSync('checked.txt','x');setTimeout(()=>{},2500)"], timeoutMs: 20_000 }] });
    first.service.kick();
    for (let i = 0; i < 200 && first.service.get(task.id)!.state !== "running"; i++) { first.service.kick(); await new Promise(resolve => setTimeout(resolve, 20)); }
    expect(first.service.get(task.id)!.state).toBe("running");
    first.service.close(); await first.store.flush();

    const second = await open(restoreLocks(first.locks));
    try {
      const started = performance.now();
      await second.service.init();
      expect(performance.now() - started).toBeLessThan(1500);
      expect(stages.reconcileAfterRestart).toBeLessThan(1500);
      expect(second.service.get(task.id)!.state).toBe("awaiting_verification");
      const done = await until(second.service, task.id, ["verified", "failed", "blocked"], 20_000);
      expect(done.state, done.reason).toBe("verified");
      expect(second.executor.runs).toBe(0);
      expect(await readFile(join(workspace, "checked.txt"), "utf8")).toBe("x");
      expect(second.locks.list()).toEqual([]);
    } finally { await second.service.drain(); second.service.close(); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, 40_000);

  async function until(service: AgentTaskService, id: string, states: string[], timeoutMs: number) {
    for (const end = Date.now() + timeoutMs; ;) {
      service.kick(); await service.settle(); const task = service.get(id)!;
      if (states.includes(task.state) || Date.now() > end) return task;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
});

describe("agent identity tokens", () => {
  it("gives launched agents their own identity and rejects forged or expired tokens", () => {
    let now = 1_000;
    const registry = new AgentRegistry([], { secret: Buffer.alloc(32, 1), now: () => now });
    const token = registry.issueAgentToken({ id: "app:tove", kind: "app", label: "Tove" }, 60_000);
    expect(registry.identityFromToken(token)).toMatchObject({ id: "app:tove", kind: "app", policy: { id: "agent", canSetComputerMode: false } });
    expect(registry.identityFromToken(registry.issueTaskToken("t-1", 60_000))).toMatchObject({ id: "task:t-1", taskId: "t-1", policy: { id: "child" } });
    const [payload] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ a: "owner", k: "app", e: now + 60_000 })).toString("base64url");
    expect(registry.identityFromToken(`${forged}.${token.split(".")[1]}`)).toBeUndefined();
    expect(new AgentRegistry([], { secret: Buffer.alloc(32, 2) }).identityFromToken(token)).toBeUndefined();
    now += 61_000;
    expect(registry.identityFromToken(`${payload}.${token.split(".")[1]}`)).toBeUndefined();
  });
});

describe("executor command lines", () => {
  it("runs Codex in a workspace-write sandbox without MCP, web or bypass flags", () => {
    const args = codexAgentExecArgs({}, { workdir: "C:/w" });
    expect(args).toContain("workspace-write");
    expect(args.join(" ")).toContain("mcp_servers={}");
    expect(args.join(" ")).not.toMatch(/dangerously|bypass|danger-full-access/);
    expect(codexAgentExecArgs({}, { workdir: "C:/w", readOnly: true, shell: false }).join(" ")).toContain("features.shell_tool=false");
    expect(codexAgentExecArgs({}, { workdir: "C:/w", windowsSandbox: "elevated" }).join(" ")).toContain('windows.sandbox="elevated"');
    expect(codexAgentExecArgs({}, { workdir: "C:/w", windowsSandbox: 'x" --dangerously' }).join(" ")).not.toContain("windows.sandbox");
  });

  it("gives Claude only file tools and test commands by default", () => {
    const tools = claudeAllowedTools({ spec: { goal: "x", checks: [{ type: "command", command: "node", args: ["--test"] }] } } as never);
    expect(tools).toContain("Edit");
    expect(tools).toContain("Bash(node:*)");
    expect(tools).not.toContain("Bash");
  });
});

function restoreLocks(previous: LockManager): LockManager {
  const locks = new LockManager();
  locks.restore({ locks: previous.list() });
  return locks;
}

describe("owner reserve calibration", () => {
  it("lets light work run on a busy machine but keeps heavy work behind the full RAM reserve", async () => {
    const busyMachine = async (): Promise<Telemetry> => ({ ...telemetry(), memory: { totalMiB: 32 * GiB, usedMiB: 27.5 * GiB, freeMiB: 4.5 * GiB } });
    const dispatcher = new ResourceDispatcher({ telemetry: busyMachine, mode: async () => effectiveComputerMode(defaultComputerModeState()), ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }) });
    expect((await dispatcher.acquire({ holder: "cli", agentId: "a", purpose: "codex", class: "light", origin: "agent", ramMiB: 512 })).granted).toBe(true);
    expect(await dispatcher.acquire({ holder: "llm", agentId: "a", purpose: "model", class: "heavy", origin: "agent", ramMiB: 2 * GiB, vramMiB: GiB })).toMatchObject({ granted: false, waitFor: "resources" });
  });
});

describe("computer activity", () => {
  const sample = (processes: ActivitySample["processes"], extra: Partial<ActivitySample> = {}): ActivitySample => ({ at: new Date().toISOString(), ok: true, totalCpuPercent: 10, processes, renders: [], ...extra });
  const assess = (samples: ActivitySample[], heavyLeaseActive = false) => assessOwnerActivity(samples, { ownerApps: ["blender", "photoshop", "touchdesigner"], ownProcessNames: ["ollama"], heavyLeaseActive });

  it("treats an open but idle application as a signal, not a block", () => {
    const result = assess([sample([{ pid: 1, name: "blender", gpuPercent: 1, vramMiB: 900, cpuPercent: 0.4 }])]);
    expect(result).toMatchObject({ busy: false, confidence: "measured" });
    expect(result.signals[0]).toMatch(/blender открыт и простаивает/);
  });

  it("detects a render and a busy owner application", () => {
    expect(assess([sample([], { renders: [{ pid: 7, name: "aerender", detail: "рендер After Effects (aerender)" }] })]).reasons[0]).toMatch(/Идёт рендер After Effects/);
    const photoshop = assess([sample([{ pid: 2, name: "photoshop", gpuPercent: 35, vramMiB: 4000, cpuPercent: 30 }])]);
    expect(photoshop.busy).toBe(true);
    expect(photoshop.reasons[0]).toMatch(/photoshop активно работает/);
  });

  it("notices high load from an application that is not on the list, but not from SnarkRoute's own runtimes", () => {
    expect(assess([sample([{ pid: 3, name: "obscuregame", gpuPercent: 80, vramMiB: 6000, cpuPercent: 20 }])]).reasons[0]).toMatch(/Высокая нагрузка от obscuregame/);
    expect(assess([sample([{ pid: 4, name: "ollama", gpuPercent: 95, vramMiB: 8000, cpuPercent: 20 }])]).busy).toBe(false);
  });

  it("averages samples and is conservative without fresh data", () => {
    const spike = [sample([{ pid: 5, name: "chrome", gpuPercent: 0, vramMiB: 300, cpuPercent: 1 }]), sample([{ pid: 5, name: "chrome", gpuPercent: 0, vramMiB: 300, cpuPercent: 1 }]), sample([{ pid: 5, name: "chrome", gpuPercent: 90, vramMiB: 300, cpuPercent: 1 }])];
    expect(assess(spike).busy).toBe(false);
    expect(assess([{ at: new Date(Date.now() - 10 * 60_000).toISOString(), ok: true, processes: [], renders: [] }])).toMatchObject({ busy: true, confidence: "unknown" });
  });
});


describe("ledger coverage", () => {
  it("separates SnarkRoute's own runs, the provider's plan-wide report and unobserved outside use", () => {
    const ledger = new QuotaLedger();
    ledger.recordMeasuredRun("codex_cli", { kind: "delegated", inputTokens: 100, outputTokens: 20 });
    ledger.recordMeasuredRun("codex_cli", { kind: "chat" });
    ledger.recordQuotaReport("codex_cli", { usedPercent: 36, source: "codex session file" });
    const coverage = ledger.coverage("codex_cli", "subscription");
    expect(coverage.measuredBySnarkRoute).toMatchObject({ delegatedRuns: 1, chatTurns: 1, inputTokens: 100, outputTokens: 20 });
    expect(coverage.providerReport).toMatchObject({ usedPercent: 36, stale: false, scope: expect.stringMatching(/включая использование вне SnarkRoute/) });
    expect(coverage.externalUsage.observed).toBe(false);
    expect(ledger.coverage("claude_code", "subscription").providerReport).toBeNull();
  });
});


describe("owner sessions", () => {
  it("are never accepted as agent tokens and expire", () => {
    let now = 1000;
    const registry = new AgentRegistry([], { secret: Buffer.alloc(32, 3), now: () => now });
    const session = registry.issueOwnerSession(60_000);
    expect(registry.verifyOwnerSession(session)).toBe(true);
    expect(registry.identityFromToken(session.slice("owner.".length))).toBeUndefined();
    expect(registry.verifyOwnerSession(registry.issueAgentToken({ id: "app:tove", kind: "app", label: "Tove" }, 60_000))).toBe(false);
    now += 61_000;
    expect(registry.verifyOwnerSession(session)).toBe(false);
  });
});
