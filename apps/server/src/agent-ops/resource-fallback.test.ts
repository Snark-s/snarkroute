import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { AgentTaskService } from "./tasks";
import { AgentOpsStore } from "./store";
import { AgentRegistry } from "./agents";
import { QuotaLedger } from "./quota-ledger";
import { LockManager } from "./locks";
import { ResourceDispatcher } from "./resources";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import type { ExecutorAdapter } from "./executors";
// 30.11.2026: these queue-mechanics tests run agents' tasks on a subscription executor, several Acceptor
// returns and the approach ladder: the legacy behaviour behind SNARK_SIMPLE=0. The default policy: simple-policy.test.ts.
beforeAll(() => { process.env.SNARK_SIMPLE = "0"; });
afterAll(() => { delete process.env.SNARK_SIMPLE; });

// 11.11.2026: an owner's SMS task preferred the local model, the GPU was held by Stable Diffusion, and the task
// waited although the permitted subscription executor was free.
describe("a preferred local executor waiting for the GPU yields to an allowed subscription", () => {
  async function fixture(editor?: () => boolean) {
    const dir = await mkdtemp(join(tmpdir(), "resource-fallback-")), store = new AgentOpsStore(join(dir, "data")), work = join(dir, "work");
    await mkdir(work);
    const mode = async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "free", by: "test", setAt: new Date().toISOString() } });
    const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 7) }), agent = registry.mcpClient("fallback-test");
    const adapter = (id: string, tier: "local" | "subscription"): ExecutorAdapter => ({ id, label: id,
      profile: { kinds: ["analysis"], quality: "normal", editsFiles: true, shell: false, pause: "stage_boundary", costTier: tier, order: tier === "local" ? 0 : 1, maxContextTokens: 8192 },
      probe: async () => ({ installed: true, authenticated: tier === "local" ? null : true, source: "test", checkedAt: new Date().toISOString() }),
      // The local model needs more VRAM than is free; the subscription needs none.
      resourceRequest: () => tier === "local" ? { class: "heavy", vramMiB: 16000, ramMiB: 128, cpuSlots: 1 } : { class: "light", ramMiB: 1, cpuSlots: 1 },
      run: vi.fn(async ctx => { await writeFile(join(ctx.workdir!, "result.txt"), id); return { ok: true, message: "done" }; }) });
    const local = adapter("local_route", "local"), subscription = adapter("codex_cli", "subscription");
    const dispatcher = new ResourceDispatcher({ mode, ownerActivity: async () => editor?.() ? { busy: true, confidence: "measured", reasons: ["blender активно работает: GPU 60%, CPU 20%, VRAM 5.0 ГБ."], signals: [], apps: ["blender"] } : { busy: false, confidence: "measured", reasons: [], signals: [] },
      telemetry: async () => ({ gpu: { name: "controlled", totalMiB: 16384, usedMiB: editor ? 0 : 14000, freeMiB: editor ? 16384 : 2384, utilizationPercent: 90 }, memory: { totalMiB: 65536, usedMiB: 1000, freeMiB: 64536 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
    const ledger = new QuotaLedger();
    ledger.recordQuotaReport("codex_cli", { source: "controlled fixture", windows: [{ id: "five_hour", label: "session", usedPercent: 0 }, { id: "week", label: "week", usedPercent: 0 }] });
    const service = new AgentTaskService({ store, registry, ledger, locks: new LockManager(), dispatcher, adapters: [local, subscription], mode, apiUrl: "http://127.0.0.1:4317", worktreeRoot: join(dir, "trees"), tickMs: 25 });
    await service.init();
    const spec = { goal: "Answer now", workspace: work, executor: "local_route", requirements: { kind: "analysis" as const, quality: "normal" as const }, permissions: { fileWrite: true, shell: "none" as const, network: false }, checks: [{ type: "file_content" as const, path: "result.txt" }] };
    const done = async () => { service.close(); await service.drain(); await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); };
    return { service, agent, spec, local, subscription, done };
  }
  it("with other executors allowed, the task runs on the subscription instead of waiting", async () => {
    const f = await fixture();
    try {
      const task = (await f.service.submit(f.agent, { ...f.spec, allowedExecutors: ["local_route", "codex_cli"] })).task;
      await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 4000 });
      expect(task.executor).toBe("codex_cli");
      expect(f.local.run).not.toHaveBeenCalled();
    } finally { await f.done(); }
  });
  it("opening an editor moves a permitted task to the subscription and leaves a pinned one waiting for the window", async () => {
    let working = true; const f = await fixture(() => working);
    try {
      const moved = (await f.service.submit(f.agent, { ...f.spec, resourceLimits: undefined, allowedExecutors: ["local_route", "codex_cli"] })).task;
      await vi.waitFor(() => expect(moved.state, moved.reason).toBe("verified"), { timeout: 4000 });
      expect(moved.executor).toBe("codex_cli"); expect(moved.routing?.resourceReason).toContain("blender"); expect(f.local.run).not.toHaveBeenCalled();
      const pinned = (await f.service.submit(f.agent, { ...f.spec, goal: "Only the local model" })).task;
      await vi.waitFor(() => expect(pinned.state, pinned.reason).toBe("waiting_window"), { timeout: 4000 }); expect(pinned.reason).toContain("blender"); expect(pinned.attempts).toEqual([]);
      working = false;
    } finally { await f.done(); }
  });
  it("a hard pin (no other executor allowed) still waits for its resources", async () => {
    const f = await fixture();
    try {
      const task = (await f.service.submit(f.agent, f.spec)).task;
      await vi.waitFor(() => expect(task.state, task.reason).toBe("waiting_resources"), { timeout: 4000 });
      expect(f.subscription.run).not.toHaveBeenCalled();
    } finally { await f.done(); }
  });
});
