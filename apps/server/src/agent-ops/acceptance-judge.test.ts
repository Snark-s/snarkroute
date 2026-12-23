import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { registerAcceptanceJudgeRoutes } from "../routes/acceptance-judge";
import { AcceptanceJudge, JUDGE_DEFAULT, judgeOrder, type JudgePick, type JudgeSettings } from "./acceptance-judge";
import { CatalogAcceptanceReviewer } from "./acceptor-reviewer";
import { AgentRegistry } from "./agents";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import { LocalRouteExecutor, type ExecutorAdapter, type ExecutorOutcome, type ExecutorRunContext } from "./executors";
import { QuotaLedger } from "./quota-ledger";
import { ResourceDispatcher } from "./resources";
import { AgentOpsStore } from "./store";
import type { AgentTask, TaskEvidence } from "./types";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
const folder = async () => { const dir = await mkdtemp(join(tmpdir(), "acceptance-judge-")); dirs.push(dir); return dir; };
const opus: JudgePick = { executor: "claude_code", model: "opus", effort: "high" }, helium: JudgePick = { executor: "gemini_free", model: "gemini-helium" };
const answer = JSON.stringify({ decision: "accept", reason: "Read content", nextStep: "done", criteria: [{ criterionId: "content", status: "confirmed", evidenceIds: ["proof"], reason: "Complete" }] });

async function fixture(settings: JudgeSettings, worker = { executor: "codex_cli", model: "gpt-5.6-sol" }) {
  const dir = await folder(), store = new AgentOpsStore(dir), registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 1) }), ledger = new QuotaLedger();
  ledger.limits.subscriptionUsageCapPercent = {};
  const dispatcher = new ResourceDispatcher({ mode: async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "background", setAt: "", by: "test" } }), ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }),
    telemetry: async () => ({ memory: { totalMiB: 64000, usedMiB: 8000, freeMiB: 56000 }, gpu: { name: "test", totalMiB: 24000, freeMiB: 24000, usedMiB: 0, utilizationPercent: 0 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
  const calls: string[] = [], seen: ExecutorRunContext[] = [], replies = new Map<string, ExecutorOutcome>();
  const adapter = (id: string, order: number): ExecutorAdapter => ({ id, label: id, profile: { kinds: ["analysis"], editsFiles: true, shell: true, maxContextTokens: 200_000, quality: "high", pause: "none", costTier: "subscription", order },
    probe: async () => ({ installed: true, authenticated: true, source: "test", checkedAt: new Date().toISOString() }), resourceRequest: () => ({ class: "light", ramMiB: 128 }),
    run: async context => { calls.push(id); seen.push(context); return replies.get(id) ?? { ok: true, message: "ok", summary: answer, model: context.model ?? id }; } });
  let gemini: ExecutorAdapter | undefined = adapter("api:gemini_free:gemini-helium", 9);
  const reviewer = new CatalogAcceptanceReviewer({ store, registry, ledger, dispatcher, adapters: [adapter("codex_cli", 0), adapter("claude_code", 1)], judge: { settings: async () => settings }, geminiJudge: async () => gemini,
    local: new LocalRouteExecutor({ pickModel: async () => undefined, runText: async () => ({ ok: false }) }) });
  const at = new Date().toISOString();
  const task = { id: "test", agentId: "mcp:test", spec: { goal: "Check content", allowedExecutors: ["codex_cli"], budget: { subscriptionRuns: 9 } }, contract: { version: 1, revision: 1, originalGoal: "Check content", expectedResult: "Complete", amendments: [], criteria: [{ id: "content", description: "Complete", review: "model", checkIndexes: [0] }] },
    attempts: [{ n: 1, ...worker, startedAt: at, endedAt: at }], reviewRuns: [], state: "awaiting_verification" } as unknown as AgentTask;
  const evidence: TaskEvidence[] = [{ id: "proof", criterionId: "content", attempt: 1, revision: 1, checkIndex: 0, independent: true, source: "file read", observedAt: at, ok: true, detail: "read", content: "text", digest: "test" }];
  const review = () => reviewer.review({ task, evidence, verdicts: [{ criterionId: "content", status: "unverifiable", evidenceIds: ["proof"], reason: "needs review" }], level: "strong", signal: new AbortController().signal, save: async () => {} });
  const close = (id: string) => ledger.recordFailure(id, { class: "quota_exhausted", message: "limit", resetsAt: new Date(Date.now() + 3600_000).toISOString(), source: "test" });
  return { review, reviewer, calls, seen, replies, close, noGemini: () => { gemini = undefined; } };
}

describe("D-32: the owner chooses the judge", () => {
  it("calls the chosen model and effort first, even when the task's executor list names another executor", async () => {
    const f = await fixture({ main: opus, reserve: null, whenBusy: "auto" });
    expect(await f.reviewer.ownerChose()).toBe(true);
    expect(await f.review()).toMatchObject({ status: "reviewed", reviewer: { executor: "claude_code", model: "opus" } });
    expect(f.calls).toEqual(["claude_code"]);
    expect(f.seen[0]).toMatchObject({ model: "opus", effort: "high", timeoutMs: 300_000 });
  });

  it("gives way to the reserve, then to any other model or waits, as the owner decided", async () => {
    const auto = await fixture({ main: opus, reserve: helium, whenBusy: "auto" });
    auto.close("claude_code");
    expect(await auto.review()).toMatchObject({ reviewer: { executor: "api:gemini_free:gemini-helium" } });
    auto.noGemini(); auto.calls.length = 0;
    expect(await auto.review()).toMatchObject({ reviewer: { executor: "codex_cli" } });
    expect(auto.seen.at(-1)!.model).toBeUndefined();
    const wait = await fixture({ main: opus, reserve: helium, whenBusy: "wait" });
    wait.close("claude_code"); wait.noGemini();
    expect(await wait.review()).toMatchObject({ status: "waiting", reason: expect.stringContaining("Жду выбранного владельцем судью") });
    expect(wait.calls).toEqual([]);
  });

  it("a quota that closes during the call moves on to the reserve; in «wait» nobody else is asked", async () => {
    const f = await fixture({ main: opus, reserve: helium, whenBusy: "wait" });
    f.replies.set("claude_code", { ok: false, failureClass: "quota_exhausted", message: "limit" });
    expect(await f.review()).toMatchObject({ reviewer: { executor: "api:gemini_free:gemini-helium" } });
    f.replies.set("api:gemini_free:gemini-helium", { ok: false, failureClass: "rate_limited", message: "Gemini request failed (429)" });
    expect(await f.review()).toMatchObject({ status: "waiting", reason: expect.stringContaining("другим не отдаю") });
    expect(f.calls).not.toContain("codex_cli");
  });

  it("puts the reserve first when the main judge's own family did the work", async () => {
    const f = await fixture({ main: opus, reserve: helium, whenBusy: "auto" }, { executor: "claude_code", model: "opus" });
    expect(await f.review()).toMatchObject({ reviewer: { executor: "api:gemini_free:gemini-helium" } });
    expect(judgeOrder({ main: opus, reserve: null, whenBusy: "auto" }, { attempts: [{ executor: "claude_code", model: "opus" }] } as never)).toEqual([opus]);
  });

  it("«Как решит Приёмщик» keeps the earlier order", async () => {
    const f = await fixture({ main: null, reserve: null, whenBusy: "auto" });
    expect(await f.reviewer.ownerChose()).toBe(false);
    expect(await f.review()).toMatchObject({ reviewer: { executor: "codex_cli" } });
  });

  it("only the owner reads and changes the choice; a wrong body is refused", async () => {
    let kind = "agent";
    const judge = new AcceptanceJudge(new AgentOpsStore(await folder()), async () => [{ executorId: "claude_code", transport: "t", models: async () => [{ id: "sonnet", label: "Sonnet", efforts: [], available: true }] }]);
    const app = Fastify();
    registerAcceptanceJudgeRoutes(app, fn => async (request, reply) => { try { return await fn({ judge } as never, { kind } as never, request, reply); } catch (error) { return reply.code((error as { httpStatus?: number; status?: number }).httpStatus ?? (error as { status?: number }).status ?? 500).send({ error: String(error) }); } });
    const url = "/api/agent-ops/acceptance-judge", put = (payload: object) => app.inject({ method: "PUT", url, payload });
    const next = { main: { executor: "claude_code", model: "sonnet" }, reserve: null, whenBusy: "wait" };
    expect((await app.inject({ url })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await put(next)).statusCode).toBeGreaterThanOrEqual(400);
    expect(await judge.settings()).toEqual(JUDGE_DEFAULT);
    kind = "owner";
    expect((await app.inject({ url })).json()).toMatchObject({ settings: JUDGE_DEFAULT, options: { codex_cli: { error: "не подключён" } } });
    expect((await put({ main: { executor: "openrouter", model: "x" }, reserve: null, whenBusy: "auto" })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await put(next)).json()).toMatchObject({ ok: true, settings: next });
    await app.close();
  });

  it("saves only models of the live list and survives a restart", async () => {
    const dir = await folder(), store = new AgentOpsStore(dir);
    const model = (id: string, available = true) => ({ id, label: id, efforts: ["high"], available, ...(available ? {} : { reason: "нет ключа" }) });
    const judge = new AcceptanceJudge(store, async () => [{ executorId: "claude_code", transport: "t", models: async () => [model("opus")] }, { executorId: "gemini_free", transport: "t", models: async () => [model("gemini-helium", false)] }]);
    expect(await judge.settings()).toEqual(JUDGE_DEFAULT);
    await expect(judge.set({ main: { executor: "claude_code", model: "gone" }, reserve: null, whenBusy: "auto" })).rejects.toThrow("нет в текущем списке");
    await expect(judge.set({ main: { ...opus, effort: "ultra" }, reserve: null, whenBusy: "auto" })).rejects.toThrow("Уровень ultra");
    await expect(judge.set({ main: opus, reserve: helium, whenBusy: "auto" })).rejects.toThrow("нет ключа");
    await expect(judge.set({ main: opus, reserve: opus, whenBusy: "auto" })).rejects.toThrow("одна и та же");
    await judge.set({ main: opus, reserve: null, whenBusy: "wait" });
    expect(await new AcceptanceJudge(new AgentOpsStore(dir), async () => []).settings()).toEqual({ main: opus, reserve: null, whenBusy: "wait" });
    await judge.set({ main: null, reserve: null, whenBusy: "auto" });
    expect((await judge.settings()).main).toBeNull();
  });
});
