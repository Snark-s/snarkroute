import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentRegistry } from "./agents";
import { CHATGPT_SHIFT_CLIENT, CHATGPT_SHIFT_ID } from "./chatgpt-shift";
import { LockManager, workspaceLockKey } from "./locks";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import { QuotaLedger } from "./quota-ledger";
import { ResourceDispatcher } from "./resources";
import { AgentOpsStore } from "./store";
import { AgentTaskService } from "./tasks";
import type { AgentTask } from "./types";

const original = "2026-12-10T17:22:09.737Z";
const endedAt = "2026-12-10T17:52:09.775Z";

async function withRestartedLock(
  configure: (task: AgentTask) => AgentTask | undefined,
  check: (fixture: {
    service: AgentTaskService; task: AgentTask; store: AgentOpsStore; locks: LockManager; dispatcher: ResourceDispatcher;
    advance: (ms: number) => void;
  }) => Promise<void>,
  automaticProcessing = true
) {
  const directory = await mkdtemp(join(tmpdir(), "paused-lock-"));
  const store = new AgentOpsStore(directory);
  const workdir = join(directory, "project");
  const key = workspaceLockKey(workdir);
  const task: AgentTask = {
    id: "t-20261210-5154e040",
    spec: { goal: "A paused legacy browser request", executor: CHATGPT_SHIFT_ID, idempotencyKey: "chatgpt-browser:fixture", permissions: { network: true } },
    title: "Paused browser request", state: "paused", reason: "Paused",
    agentId: CHATGPT_SHIFT_CLIENT, executor: CHATGPT_SHIFT_ID, workdir,
    chain: { rootTaskId: "t-20261210-5154e040", depth: 1, agents: [CHATGPT_SHIFT_CLIENT], fingerprints: [] },
    fingerprint: "fixture", priority: 50, createdAt: original, updatedAt: endedAt, pauseRequestedAt: endedAt,
    excludedExecutors: {}, lockKeys: [key], reviewPending: true,
    attempts: [{ n: 1, executor: CHATGPT_SHIFT_ID, startedAt: original, endedAt, outcome: "failed" }],
  };
  const persisted = configure(task);
  const originalLocks = new LockManager({ now: () => Date.parse(original) });
  originalLocks.tryAcquire([key], { taskId: task.id, agentId: task.agentId });
  let now = Date.parse("2026-12-12T09:43:24.065Z");
  const locks = new LockManager({ now: () => now, persist: state => store.writeState("locks", state) });
  locks.restore({ locks: originalLocks.list() });
  const mode = async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "free", by: "test", setAt: original } }, new Date(now));
  const dispatcher: ResourceDispatcher = new ResourceDispatcher({
    mode, now: () => now, stillActive: async lease => service.hasUnconfirmedLeaseHolder(lease.holder), ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }),
    telemetry: async () => ({ memory: { totalMiB: 1000, freeMiB: 1000, usedMiB: 0 }, cpuCount: 2, capturedAt: original }),
  });
  const service: AgentTaskService = new AgentTaskService({
    store, locks, dispatcher, registry: new AgentRegistry([directory], { secret: Buffer.alloc(32, 7) }),
    ledger: new QuotaLedger(), adapters: [], mode, apiUrl: "http://127.0.0.1:1", worktreeRoot: directory,
    tickMs: 60_000, automaticProcessing, now: () => now, workspace: { alive: async () => false },
  });
  if (persisted?.leaseId) dispatcher.restore({ leases: [{
    id: persisted.leaseId, holder: persisted.id, agentId: persisted.agentId, purpose: "Former operation", class: "heavy", origin: "agent",
    ramMiB: 400, vramMiB: 400, cpuSlots: 1, diskHeavy: false, estimateSource: "default",
    ttlMs: 1000, state: "active", grantedAt: original, heartbeatAt: original, peakVramDeltaMiB: 0, peakRamDeltaMiB: 0,
  }] });
  try {
    if (persisted) await store.saveTask(persisted);
    await service.init();
    await service.settle();
    await check({ service, task, store, locks, dispatcher, advance: ms => { now += ms; } });
  } finally {
    service.close();
    await service.drain();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

const identities = new AgentRegistry([], { secret: Buffer.alloc(32, 8) });

describe("completed task archive", () => {
  it("restores paused Foreman monitoring without reopening the accepted task", async () => {
    await withRestartedLock(task => ({
      ...task, state: "verified", finishedAt: endedAt, reason: "Accepted", reviewPending: false,
      spec: { goal: "Monitor an accepted task", foreman: { regressionIntervalMs: 60_000 } },
      attempts: [{ ...task.attempts[0], outcome: "succeeded" }],
    }), async ({ task, service, locks }) => {
      const saved = service.get(task.id)!;
      expect(saved.state).toBe("verified");
      expect(saved.pauseRequestedAt).toBe(endedAt);
      expect(saved.reason).toBe("Accepted");
      expect(locks.heldBy(task.id)).toHaveLength(0);
      await service.resume(task.id, identities.owner("test"));
      expect(saved.state).toBe("verified");
      expect(saved.pauseRequestedAt).toBeUndefined();
      expect(saved.attempts).toHaveLength(1);
    });
  });

  it("keeps a legacy ChatGPT ticket pinned to its original client after restart", async () => {
    await withRestartedLock(task => task, async ({ task, service }) => {
      const saved = service.get(task.id)!;
      expect(service.handoffView(saved).blocked).toContain("исходным клиентом");
      await expect(service.startDispatch(task.id, identities.owner("test"), {
        executor: "codex_cli", model: "default", requestKey: "do-not-reassign",
      })).rejects.toMatchObject({ code: "DISPATCH_BLOCKED" });
      expect(saved.state).toBe("paused");
      expect(saved.spec.executor).toBe(CHATGPT_SHIFT_ID);
    });
  });

  it("keeps the task, progress timestamp and history while toggling its archive view", async () => {
    await withRestartedLock(task => ({ ...task, state: "failed", finishedAt: endedAt, pauseRequestedAt: undefined, reviewPending: false }), async ({ task, service, store }) => {
      const owner = identities.owner("test");
      const before = service.requireReadable(task.id, owner).updatedAt;
      await service.archive(task.id, owner, true);
      expect(service.list({ archive: "unarchived" })).toHaveLength(0);
      expect(service.list({ archive: "archived" })).toHaveLength(1);
      expect(service.list()).toHaveLength(1);
      expect((await store.loadTasks()).find(item => item.id === task.id)?.archivedAt).toBeDefined();
      expect(service.requireReadable(task.id, owner).updatedAt).toBe(before);
      await service.archive(task.id, owner, false);
      expect(service.list({ archive: "archived" })).toHaveLength(0);
      expect((await store.loadTasks()).find(item => item.id === task.id)?.archivedAt).toBeUndefined();
      expect((await service.events(task.id)).map(event => event.type)).toContain("task_unarchived");
    });
  });
  it("protects the operation and rejects archiving paused tasks", async () => {
    await withRestartedLock(task => task, async ({ task, service }) => {
      await expect(service.archive(task.id, identities.anonymous(), true)).rejects.toMatchObject({ code: "OWNER_ONLY" });
      await expect(service.archive(task.id, identities.owner("test"), true)).rejects.toMatchObject({ code: "TASK_NOT_TERMINAL" });
    });
  });
});

describe("paused workspace lock recovery", () => {
  it("loads a rehearsal copy without reconciling or processing its queue", async () => {
    await withRestartedLock(task => task, async ({ service, locks, task, store }) => {
      service.kick();
      await service.settle();
      expect(service.get(task.id)).toMatchObject({ state: "paused", attempts: task.attempts, lockKeys: task.lockKeys });
      expect(locks.list()).toHaveLength(1);
      expect(await store.readEvents(task.id)).toEqual([]);
    }, false);
  });

  it("releases the observed fence for an ended legacy chat ticket without resuming or restarting the task", async () => {
    await withRestartedLock(task => task, async ({ service, locks, task, store }) => {
      expect(locks.list()).toEqual([]);
      expect(service.get(task.id)).toMatchObject({ state: "paused", pauseRequestedAt: endedAt, attempts: task.attempts, lockKeys: [], reviewPending: true });
      expect((await store.readEvents(task.id)).map(event => event.type)).toContain("suspect_workspace_lock_released");
    });
  });

  it("keeps a PID-bearing attempt locked after its root process disappears", async () => {
    await withRestartedLock(task => { task.attempts[0]!.pid = 47; return task; }, async ({ service, locks, advance }) => {
      expect(locks.list()[0]).toMatchObject({ state: "suspect", reconciliation: { reason: expect.stringContaining("всех процессов") } });
      advance(61_000);
      service.kick();
      await service.settle();
      expect(locks.list()).toHaveLength(1);
    });
  });

  it("keeps an ended local attempt locked when no scoped browser ticket exists", async () => {
    await withRestartedLock(task => {
      task.spec.executor = "codex_cli";
      return task;
    }, async ({ locks }) => {
      expect(locks.list()[0]).toMatchObject({ state: "suspect", reconciliation: { reason: expect.stringContaining("всех процессов") } });
    });
  });

  it("keeps an expired resource lease while a paused lock has an unconfirmed writer", async () => {
    await withRestartedLock(task => ({ ...task, leaseId: "previous-lease" }), async ({ locks, dispatcher, service, task }) => {
      await dispatcher.expireStale();
      expect(service.hasUnconfirmedLeaseHolder(task.id)).toBe(true);
      expect(locks.list()).toHaveLength(1);
      expect(dispatcher.list()).toEqual([expect.objectContaining({ id: "previous-lease", state: "expired_unverified" })]);
    });
  });

  it("keeps the workspace locked when an external effect was never reconciled", async () => {
    await withRestartedLock(task => {
      task.effects = [{ key: "send", description: "Send once", check: { type: "file_exists", path: "proof.txt" }, state: "unknown" }];
      return task;
    }, async ({ locks }) => {
      expect(locks.list()[0]).toMatchObject({ state: "suspect", reconciliation: { reason: expect.stringContaining("внешнего действия") } });
    });
  });

  it("keeps a lock when the owner record is missing", async () => {
    await withRestartedLock(() => undefined, async ({ locks }) => {
      expect(locks.list()[0]).toMatchObject({ state: "suspect", reconciliation: { reason: expect.stringContaining("не найдено") } });
    });
  });

  it("says what the lock protects, who waits for it and how it is lifted, and rechecks on the owner's word only", async () => {
    await withRestartedLock(task => { task.attempts[0]!.pid = 47; return task; }, async ({ service, task, locks, advance }) => {
      const peer = { ...structuredClone(task), id: "t-20261212-00000001", title: "Waits for the folder", state: "queued" as const, workdir: join(task.workdir!, "src"), pauseRequestedAt: undefined, attempts: [] };
      const stranger = { ...structuredClone(peer), id: "t-20261212-00000002", workdir: join(task.workdir!, "..", "other") };
      const tasks = (service as unknown as { tasks: Map<string, AgentTask> }).tasks;
      tasks.set(peer.id, peer); tasks.set(stranger.id, stranger);
      const [lock] = service.lockReport();
      expect(lock).toMatchObject({ ownerTaskId: task.id, owner: { title: "Paused browser request", state: "paused" }, executor: "ended", waiting: [{ id: peer.id, title: peer.title }], recovery: expect.stringContaining("закрой его") });
      await expect(service.recheckLocks(identities.anonymous())).rejects.toMatchObject({ code: "OWNER_ONLY" });
      const first = locks.list()[0]!.reconciliation!.checkedAt;
      advance(1000);
      expect(await service.recheckLocks(identities.owner("test"))).toHaveLength(1);
      expect(locks.list()[0]!.reconciliation!.checkedAt).toBe(first);
      tasks.get(task.id)!.attempts[0]!.pid = undefined;
      expect(await service.recheckLocks(identities.owner("test"))).toEqual([]);
      tasks.delete(peer.id); tasks.delete(stranger.id);
    });
  });

  it("closes a paused task the owner no longer needs: lock lifted, history kept, nothing restarted", async () => {
    await withRestartedLock(task => { task.attempts[0]!.pid = 47; return task; }, async ({ service, task, locks, store }) => {
      await expect(service.closeObsolete(task.id, identities.anonymous())).rejects.toMatchObject({ code: "OWNER_ONLY" });
      await service.closeObsolete(task.id, identities.owner("test"));
      expect(service.get(task.id)).toMatchObject({ state: "cancelled", archivedAt: expect.any(String), reason: expect.stringContaining("Закрыто как ненужное") });
      expect(service.get(task.id)!.attempts).toHaveLength(1);
      expect(locks.list()).toEqual([]);
      expect((await store.readEvents(task.id)).map(event => event.type)).toContain("task_archived");
    });
  });

  it("refuses to close a task whose external action was never reconciled", async () => {
    await withRestartedLock(task => {
      task.effects = [{ key: "send", description: "Send once", check: { type: "file_exists", path: "proof.txt" }, state: "unknown" }];
      return task;
    }, async ({ service, task }) => {
      await expect(service.closeObsolete(task.id, identities.owner("test"))).rejects.toMatchObject({ code: "TASK_BUSY" });
      expect(service.get(task.id)!.state).toBe("paused");
    });
  });

  it("holds new starts for a restart, names only real work as working and goes on when released", async () => {
    await withRestartedLock(task => ({ ...task, state: "queued", pauseRequestedAt: undefined, reviewPending: false, attempts: [], agentId: "owner", executor: undefined, spec: { goal: "Queued work", executor: "auto" }, lockKeys: [] }), async ({ service, task }) => {
      const tasks = service as unknown as { tryStart: (task: AgentTask) => Promise<void> }, started: string[] = [];
      tasks.tryStart = async item => { started.push(item.id); };
      expect(service.workingTasks()).toEqual([]);
      service.holdStarts(true); service.kick(); await service.settle();
      expect(started).toEqual([]);
      service.get(task.id)!.effects = [{ key: "send", description: "Send", check: { type: "file_exists", path: "x" }, state: "started" }];
      expect(service.workingTasks()).toEqual([{ id: task.id, title: task.title }]);
      service.get(task.id)!.effects = [];
      service.get(task.id)!.nextAttemptAt = undefined;
      service.holdStarts(false); await service.settle();
      expect(started).toContain(task.id);
    });
  });

  it("archives old test runs only", async () => {
    await withRestartedLock(task => ({ ...task, state: "failed", pauseRequestedAt: undefined, reviewPending: false, finishedAt: "2026-12-01T00:00:00.000Z", spec: { ...task.spec, idempotencyKey: "smoke-auto-1" } }), async ({ service, task }) => {
      const real = { ...structuredClone(task), id: "t-20261201-00000009", spec: { goal: "Real work" } };
      (service as unknown as { tasks: Map<string, AgentTask> }).tasks.set(real.id, real);
      await expect(service.archiveOldTests(identities.anonymous())).rejects.toMatchObject({ code: "OWNER_ONLY" });
      expect(await service.archiveOldTests(identities.owner("test"))).toEqual([task.id]);
      expect(service.get(real.id)!.archivedAt).toBeUndefined();
      expect(await service.archiveOldTests(identities.owner("test"))).toEqual([]);
    });
  });

  it("cannot release a previous fence after the same owner acquires it again", () => {
    const locks = new LockManager();
    const owner = { taskId: "a", agentId: "agent" };
    locks.tryAcquire(["workspace:project"], owner);
    locks.restore({ locks: locks.list() });
    const previous = locks.list()[0]!;
    locks.tryAcquire(["workspace:project"], owner);
    expect(locks.releaseSuspect(previous)).toBe(false);
    expect(locks.list()[0]!.fencing).toBeGreaterThan(previous.fencing);
  });
});
