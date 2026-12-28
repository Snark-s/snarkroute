import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentOps } from "./index";
import { AgentRegistry } from "./agents";
import { openChatgptBrowserTask } from "./chatgpt-browser-task";
import { CHATGPT_INTERACTIVE_ID, ChatgptShiftExecutor, createChatgptShift } from "./chatgpt-shift";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import { LockManager } from "./locks";
import { QuotaLedger } from "./quota-ledger";
import { ResourceDispatcher } from "./resources";
import { AgentOpsStore } from "./store";
import { AgentTaskService } from "./tasks";

const body = (idempotencyKey = "owner-2026-12-10-contest") => ({
  request: "Заполни черновик заявки на конкурс", title: "Заявка на конкурс",
  url: "https://forms.example.org/contest", idempotencyKey
});
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });

async function setup(directory?: string) {
  const home = directory ?? await mkdtemp(join(tmpdir(), "chatgpt-browser-"));
  if (!directory) cleanup.push(() => rm(home, { recursive: true, force: true }));
  const sandbox = join(home, "sandbox");
  await mkdir(sandbox, { recursive: true });
  const shift = createChatgptShift(), registry = new AgentRegistry([sandbox], { secret: Buffer.alloc(32, 7) });
  const mode = async () => effectiveComputerMode({ ...defaultComputerModeState(),
    manual: { mode: "free", setAt: new Date().toISOString(), by: "test" } });
  const dispatcher = new ResourceDispatcher({ mode, ownerActivity: async () => ({
    busy: false, confidence: "measured", reasons: [], signals: []
  }), telemetry: async () => ({
    memory: { freeMiB: 16000, totalMiB: 32000, usedMiB: 16000 }, cpuCount: 16, capturedAt: new Date().toISOString()
  }) });
  const store = new AgentOpsStore(join(home, "data"));
  const locks = new LockManager(), ledger = new QuotaLedger();
  const tasks = new AgentTaskService({ store, registry, locks, dispatcher, ledger, mode, adapters: [new ChatgptShiftExecutor(shift)],
    apiUrl: "http://127.0.0.1:1", worktreeRoot: join(home, "worktrees"), tickMs: 60_000 });
  await tasks.init();
  cleanup.push(async () => { tasks.close(); await tasks.drain(); });
  const identity = registry.mcpClient("snarkbridge-chatgpt");
  const open = (input: unknown = body(), by = identity, timeoutMs?: number) =>
    openChatgptBrowserTask({ registry, tasks } as AgentOps, shift, by, input, { timeoutMs });
  return { home, open, identity, registry, tasks, shift, dispatcher, ledger, locks, store };
}

describe("D-29: registration of the authenticated caller", () => {
  it.each(["absent", "free", "busy"] as const)("issues a signed ticket with the scheduled shift %s", async state => {
    const f = await setup();
    if (state !== "absent") f.shift.checkIn();
    const end = state === "busy" ? f.ledger.begin("chatgpt_shift") : undefined;
    try {
      const result = await f.open();
      expect(result).toMatchObject({ state: "running", ticket: { taskId: result.taskId, taskToken: expect.any(String) } });
      expect(f.registry.identityFromToken(result.ticket?.taskToken)?.taskId).toBe(result.taskId);
      expect(f.tasks.get(result.taskId)).toMatchObject({ executor: CHATGPT_INTERACTIVE_ID, resourceOrigin: "owner" });
      expect(f.dispatcher.list()).toHaveLength(0);
      expect(f.shift.present()).toBe(state !== "absent");
      expect((await f.shift.next(f.identity.id, 0)).ticket).toBeNull();
      expect(f.shift.board()).toHaveLength(0);
    } finally { end?.(); }
  });

  it("deduplicates concurrent calls and lets independent callers proceed", async () => {
    const f = await setup();
    const [first, retry, other] = await Promise.all([
      f.open(), f.open(), f.open(body("owner-2026-12-10-other"))
    ]);
    expect(first.ticket).toBeTruthy();
    expect(retry.ticket?.id).toBe(first.ticket?.id);
    expect(retry.ticket?.taskToken).toBe(first.ticket?.taskToken);
    expect(other.taskId).not.toBe(first.taskId);
    expect(other.ticket).toBeTruthy();
    expect(await f.store.loadTasks()).toHaveLength(2);
  });

  it("dispatches a real scheduled ticket while the interactive browser task stays active", async () => {
    const f = await setup(), direct = await f.open();
    f.shift.checkIn();
    await f.tasks.refreshExecutorProbes();
    const workspace = join(f.home, "sandbox", "scheduled");
    await mkdir(workspace);
    const { task } = await f.tasks.submit(f.registry.owner("test"), {
      goal: "Предоставить отдельный текст для фоновой смены",
      requirements: { kind: "text" },
      workspace, executor: "chatgpt_shift", allowedExecutors: ["chatgpt_shift"]
    });
    const scheduled = await f.shift.next(f.identity.id, 4_000);
    expect(task.state, task.reason).toBe("running");
    expect(scheduled.ticket).toMatchObject({ taskId: task.id });
    expect(scheduled.ticket).not.toHaveProperty("taskToken");
    expect(f.tasks.get(direct.taskId)?.state).toBe("running");
  });

  it("refuses another caller and rejects body-supplied authority", async () => {
    const f = await setup();
    await expect(f.open(body(), f.registry.mcpClient("snarkbridge-other"))).rejects.toMatchObject({ code: "CHATGPT_ONLY" });
    await expect(f.open({ ...body(), executor: CHATGPT_INTERACTIVE_ID })).rejects.toMatchObject({ code: "BAD_SPEC" });
    await expect(f.tasks.submit(f.identity, { goal: "Повторить запрос через общую очередь", idempotencyKey: "chatgpt-browser:fake-key" }))
      .rejects.toMatchObject({ code: "CALLER_KEY_RESERVED" });
    expect(await f.store.loadTasks()).toHaveLength(0);
  });

  it("closes a cancelled ticket and releases its lock", async () => {
    const f = await setup(), result = await f.open();
    await f.tasks.cancel(result.taskId, f.registry.owner("test"));
    expect(f.tasks.get(result.taskId)?.state).toBe("cancelled");
    expect(f.locks.list()).toHaveLength(0);
    await expect(f.shift.read(result.ticket?.id, "report.md")).rejects.toMatchObject({ code: "no_ticket" });
    expect(await f.open()).toMatchObject({ taskId: result.taskId, ticket: null });
  });

  it("expires the ticket and releases its lock", async () => {
    const f = await setup(), result = await f.open(body(), f.identity, 100);
    expect(result.ticket).toBeTruthy();
    await vi.waitFor(() => expect(f.tasks.get(result.taskId)?.state).toBe("failed"));
    expect(f.locks.list()).toHaveLength(0);
    expect(await f.open()).toMatchObject({ taskId: result.taskId, ticket: null });
  });

  it("hands in the report to the independent Acceptor", async () => {
    const f = await setup(), result = await f.open();
    await expect(f.shift.read(result.ticket?.id, "report.md", "owner")).rejects.toMatchObject({ code: "no_ticket" });
    await f.shift.save(result.ticket?.id, "report.md", "Черновик заполнен, отправки не было.", f.identity.id);
    await f.shift.done(result.ticket?.id, "Черновик заполнен, отправки не было.", "ChatGPT", f.identity.id);
    await vi.waitFor(() => expect(f.tasks.get(result.taskId)?.state).toBe("verified"));
    expect(f.shift.present()).toBe(false);
  });

  it("reconciles a lost session after restart without reissuing or dispatching it", async () => {
    const first = await setup(), result = await first.open();
    first.tasks.close();
    await first.tasks.drain();
    const second = await setup(first.home);
    expect(await second.open()).toMatchObject({ taskId: result.taskId, ticket: null });
    expect(second.tasks.get(result.taskId)?.attempts).toHaveLength(1);
    expect(second.shift.board()).toHaveLength(0);
    // The start no longer waits for the check of the interrupted attempt; the folder stays locked exactly until it ends.
    await vi.waitFor(() => expect(second.locks.list()).toHaveLength(0), { timeout: 10_000 });
    expect(second.tasks.get(result.taskId)?.attempts).toHaveLength(1);
    expect(second.tasks.get(result.taskId)?.state).not.toBe("running");
  });

  it("adopts an unstarted legacy browser task with its original contract and effects", async () => {
    const first = await setup();
    const result = await first.open({ ...body(), effects: [{
      key: "send", description: "Отправить заявку", browser: { url: body().url, method: "POST", selector: "button[type=submit]" },
      check: { type: "browser_read", url: body().url + "/success", text: "Спасибо" }
    }] });
    const old = structuredClone(first.tasks.get(result.taskId)!);
    first.tasks.close();
    await first.tasks.drain();
    await first.store.saveTask({ ...old, state: "waiting_executor", reason: "занят: 1 из 1", executor: undefined,
      callerExecution: undefined, attempts: [], lockKeys: [], spec: { ...old.spec, executor: "chatgpt_shift" } });
    const second = await setup(first.home);
    expect(second.tasks.get(result.taskId)?.state).toBe("paused");
    expect(await second.open()).toMatchObject({ taskId: result.taskId, deduplicated: true, state: "running", ticket: { taskToken: expect.any(String) } });
    expect(second.tasks.get(result.taskId)?.effects).toEqual(old.effects);
    expect(await second.store.loadTasks()).toHaveLength(1);
  });
});
