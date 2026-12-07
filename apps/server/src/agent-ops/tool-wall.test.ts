import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { AgentTaskService, toolWall } from "./tasks";
import { AgentOpsStore } from "./store";
import { AgentRegistry } from "./agents";
import { QuotaLedger } from "./quota-ledger";
import { LockManager } from "./locks";
import { ResourceDispatcher } from "./resources";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import type { ExecutorAdapter } from "./executors";
import type { Attempt } from "./types";
// 30.11.2026: these queue-mechanics tests run agents' tasks on a subscription executor, several Acceptor
// returns and the approach ladder: the legacy behaviour behind SNARK_SIMPLE=0. The default policy: simple-policy.test.ts.
beforeAll(() => { process.env.SNARK_SIMPLE = "0"; });
afterAll(() => { delete process.env.SNARK_SIMPLE; });

const REFUSAL = "Действие должно принадлежать действующему инструментальному исполнителю.";
const call = (tool: string, ok: boolean, error?: string) => ({ id: randomUUID(), attempt: 1, at: "2026-11-11T18:41:03Z", tool, arguments: {}, ok, result: ok ? { fine: true } : { error } });
const attempt = (n: number, ...calls: ReturnType<typeof call>[]) => ({ n, executor: "buzha_codex", startedAt: "2026-11-11T18:39:23Z", toolCalls: calls }) as unknown as Attempt;

describe("the same tool refusal twice in a row stops the task (D-03)", () => {
  it("recognises the wall of 11.11.2026: sms_reply refused identically and never worked", () => {
    const first = attempt(1, call("sms_inbox", true), call("sms_sent", true), call("sms_reply", false, REFUSAL));
    expect(toolWall([first])).toBeUndefined();
    expect(toolWall([first, attempt(2, call("sms_inbox", true), call("sms_reply", false, REFUSAL), call("sms_sent", true))])).toEqual({ tool: "sms_reply", error: REFUSAL, attempts: 2, workedEarlier: false });
  });
  it("numbers inside the text do not hide the repeat; an attempt without tool calls is skipped", () => {
    const a = attempt(1, call("browser_upload", false, "HTTP 503 after 1200 ms")), b = attempt(3, call("browser_upload", false, "HTTP 503 after 4100 ms"));
    expect(toolWall([a, attempt(2), b])).toMatchObject({ tool: "browser_upload" });
  });
  it("recognises a resource that disappeared after the tool had worked earlier in the task", () => {
    const unavailable = "Chrome Profile 13 is not connected";
    expect(toolWall([
      attempt(1, call("browser_snapshot", true)),
      attempt(2, call("browser_snapshot", false, unavailable)),
      attempt(3, call("browser_snapshot", false, unavailable))
    ])).toEqual({ tool: "browser_snapshot", error: unavailable, attempts: 2, workedEarlier: true });
  });
  it("is not a wall when the tool worked during the streak, the refusal changed, or the last attempt got through", () => {
    expect(toolWall([attempt(1, call("browser_click", true), call("browser_click", false, "нет элемента")), attempt(2, call("browser_click", false, "нет элемента"))])).toBeUndefined();
    expect(toolWall([attempt(1, call("sms_reply", false, REFUSAL)), attempt(2, call("sms_reply", false, "Номер владельца не привязан."))])).toBeUndefined();
    expect(toolWall([attempt(1, call("sms_reply", false, REFUSAL)), attempt(2, call("sms_inbox", true))])).toBeUndefined();
    expect(toolWall([attempt(1, call("sms_reply", false, REFUSAL)), attempt(2, call("sms_reply", false, REFUSAL))], 3)).toBeUndefined();
  });

  /**
   * 12.11.2026: Buzha's extension was switched off in the middle of a task, browser_* had worked at the start, and the
   * task spent four empty attempts. The queue must stop on the second identical refusal of the lost resource.
   */
  it("stops on the second identical refusal when the environment disappears mid-task", async () => {
    const gone = "Chrome Profile 13 is not connected";
    const dir = await mkdtemp(join(tmpdir(), "tool-wall-lost-")), store = new AgentOpsStore(join(dir, "data")), work = join(dir, "work");
    await mkdir(work);
    const mode = async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "free", by: "test", setAt: new Date().toISOString() } });
    const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 7) }), agent = registry.mcpClient("tool-wall-lost-test");
    const adapter: ExecutorAdapter = { id: "codex_cli", label: "controlled executor",
      profile: { kinds: ["analysis"], quality: "normal", editsFiles: true, shell: false, pause: "stage_boundary", costTier: "subscription", order: 1, maxContextTokens: 8192 },
      probe: async () => ({ installed: true, authenticated: true, source: "test", checkedAt: new Date().toISOString() }),
      resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
      // The first attempt reads the page; then the profile window is closed and every later call refuses identically.
      run: vi.fn(async ctx => {
        const n = ctx.task.attempts.at(-1)!.n;
        await ctx.onToolCall?.({ ...(n === 1 ? call("browser_snapshot", true) : call("browser_snapshot", false, gone)), attempt: n });
        return { ok: true, message: "done", summary: "claims the page was read" };
      }) };
    const dispatcher = new ResourceDispatcher({ mode, ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }), telemetry: async () => ({ memory: { totalMiB: 65536, usedMiB: 1000, freeMiB: 64536 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
    const ledger = new QuotaLedger();
    ledger.recordQuotaReport("codex_cli", { source: "controlled fixture", windows: [{ id: "five_hour", label: "session", usedPercent: 0 }, { id: "week", label: "week", usedPercent: 0 }] });
    const service = new AgentTaskService({ store, registry, ledger, locks: new LockManager(), dispatcher, adapters: [adapter], mode, apiUrl: "http://127.0.0.1:4317", worktreeRoot: join(dir, "trees"), tickMs: 25 });
    await service.init();
    try {
      const task = (await service.submit(agent, { goal: "Read the page in Buzha's profile", workspace: work, executor: "codex_cli", requirements: { kind: "analysis", quality: "normal" }, permissions: { fileWrite: true, shell: "none", network: false },
        checks: [{ type: "file_content", path: "answer.md" }], retry: { delayMs: 10, maxDelayMs: 20 }, budget: { activeMinutes: 5, subscriptionRuns: 12 } })).task;
      await vi.waitFor(() => expect(task.state, task.reason).toBe("failed"), { timeout: 8000 });
      // One working attempt plus exactly two identical refusals: the remaining attempts are never spent.
      expect(adapter.run).toHaveBeenCalledTimes(3);
      expect(task.attempts.flatMap(a => a.toolCalls ?? []).filter(c => !c.ok)).toHaveLength(2);
      expect(task.reason).toMatch(/Инструмент browser_snapshot 2 попытки подряд/);
      expect(task.reason).toContain(gone);
      expect(task.reason).toContain("среда пропала посреди работы");
      expect((await service.events(task.id)).some(event => event.type === "tool_wall")).toBe(true);
    } finally { service.close(); await service.drain(); await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }, 20000);

  it("the queue stops after the second attempt instead of climbing the ladder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tool-wall-")), store = new AgentOpsStore(join(dir, "data")), work = join(dir, "work");
    await mkdir(work);
    const mode = async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "free", by: "test", setAt: new Date().toISOString() } });
    const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 7) }), agent = registry.mcpClient("tool-wall-test");
    let run = 0;
    const adapter: ExecutorAdapter = { id: "codex_cli", label: "controlled executor",
      profile: { kinds: ["analysis"], quality: "normal", editsFiles: true, shell: false, pause: "stage_boundary", costTier: "subscription", order: 1, maxContextTokens: 8192 },
      probe: async () => ({ installed: true, authenticated: true, source: "test", checkedAt: new Date().toISOString() }),
      resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }),
      run: vi.fn(async ctx => { run += 1; await ctx.onToolCall?.({ ...call("sms_reply", run === 1, run === 1 ? undefined : REFUSAL), attempt: ctx.task.attempts.at(-1)!.n }); return { ok: true, message: "done", summary: "claims the answer was sent" }; }) };
    const dispatcher = new ResourceDispatcher({ mode, ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }), telemetry: async () => ({ memory: { totalMiB: 65536, usedMiB: 1000, freeMiB: 64536 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
    const ledger = new QuotaLedger();
    ledger.recordQuotaReport("codex_cli", { source: "controlled fixture", windows: [{ id: "five_hour", label: "session", usedPercent: 0 }, { id: "week", label: "week", usedPercent: 0 }] });
    const service = new AgentTaskService({ store, registry, ledger, locks: new LockManager(), dispatcher, adapters: [adapter], mode, apiUrl: "http://127.0.0.1:4317", worktreeRoot: join(dir, "trees"), tickMs: 25 });
    await service.init();
    try {
      const task = (await service.submit(agent, { goal: "Answer the SMS", workspace: work, executor: "codex_cli", requirements: { kind: "analysis", quality: "normal" }, permissions: { fileWrite: true, shell: "none", network: false },
        checks: [{ type: "file_content", path: "answer.md" }], retry: { delayMs: 10, maxDelayMs: 20 }, budget: { activeMinutes: 5, subscriptionRuns: 12 } })).task;
      await vi.waitFor(() => expect(task.state, task.reason).toBe("failed"), { timeout: 6000 });
      expect(adapter.run).toHaveBeenCalledTimes(3);
      expect(task.reason).toMatch(/Инструмент sms_reply 2 попытки подряд.*починка инструмента/s);
      expect(task.strategyRotations ?? 0).toBe(0);
      expect(task.ladder).toBeUndefined();
    } finally { service.close(); await service.drain(); await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
});
