import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JabberwockExecutor, type JabberwockRuntime } from "./jabberwock-executor";
import { rankExecutors } from "./router";
import type { ExecutorRunContext } from "./executors";

function fakeRuntime(final: "completed" | "blocked") {
  const calls: Record<string, unknown[]> = { project: [], task: [], route: [] };
  let polls = 0;
  const runtime: JabberwockRuntime = {
    memory: {
      list_projects: () => [{ id: "p-existing", root_path: "C:\\work\\site\\" }],
      create_project: input => { calls.project.push(input); return { id: "p-new" }; },
      create_task: input => { calls.task.push(input); return { id: "jt-1" }; }
    },
    runner: {
      create_route: input => { calls.route.push(input); return { id: "route-1", status: "running" }; },
      get_route_state: () => (++polls < 2 ? { status: "running", completedSteps: 0, totalSteps: 1, changedFiles: [] }
        : final === "completed" ? { status: "completed", summary: "Готово", completedSteps: 1, totalSteps: 1, changedFiles: ["index.html"] }
        : { status: "blocked", blockedReason: { blockedReason: "нужен выбор архитектуры" }, completedSteps: 0, totalSteps: 1, changedFiles: [] }),
      cancel_route: () => undefined
    }
  };
  return { runtime, calls };
}

const context = (workdir: string | undefined): ExecutorRunContext => ({
  task: { id: "t-20261104-aaaaaaaa", spec: { goal: "Собрать страницу\nподробности", acceptance: ["Страница открывается"], permissions: { fileWrite: true } } } as never,
  workdir, prompt: "Собери страницу", brief: "Правила", env: {}, signal: new AbortController().signal, timeoutMs: 60_000, maxTurns: 10,
  log: () => undefined, onPid: () => undefined
});

describe("D5: Jabberwock as an opt-in executor", () => {
  it("waits for resources and resumes the saved route through verification rather than creating another", async () => {
    const { runtime, calls } = fakeRuntime("blocked"); let resumed = false;
    runtime.runner.get_route_state = () => ({ status: resumed ? "completed" : "blocked", completedSteps: resumed ? 1 : 0, totalSteps: 1, changedFiles: [], blockedReason: { code: "verification_exhausted", evidence: ["RESOURCE_LEASE_DENIED: owner is busy"] } });
    runtime.runner.continue_route = input => { expect(input.resolution).toContain("mutation journal"); resumed = true; };
    const adapter = new JabberwockExecutor({ runtime: () => runtime, pollMs: 1 });
    const ctx = context("C:/work/site"); ctx.checkpoint = async state => { ctx.task.executorState = { jabberwock: state }; };
    expect(await adapter.run(ctx)).toMatchObject({ ok: false, waitForResources: expect.stringContaining("RESOURCE_LEASE_DENIED") });
    expect(await adapter.run(ctx)).toMatchObject({ ok: true });
    expect(calls.route).toHaveLength(1);
  });
  it("gates automatic work on accepted tool evidence and selects a fixed local model with a GPU lease", async () => {
    const { runtime } = fakeRuntime("completed");
    const adapter = new JabberwockExecutor({ runtime: () => runtime, pickModel: async () => ({ provider: "local_openai", providerModelId: "qwen3:8b", displayName: "Qwen", runtimeId: "ollama", contextTokens: 8192 }), proof: async () => undefined });
    const probe = await adapter.probe();
    expect(probe).toMatchObject({ installed: true, workspaceVerified: false, model: "qwen3:8b", runtimeId: "ollama" });
    expect(adapter.resourceRequest(context("x").task, probe)).toMatchObject({ class: "heavy", runtimeId: "ollama", modelId: "qwen3:8b" });
    const base = { spec: { goal: "Правка", requirements: { kind: "code_edit", quality: "normal" } }, adapters: [adapter], probes: new Map([[adapter.id, probe]]), policy: { allowedExecutors: ["local_route"] } } as never as Parameters<typeof rankExecutors>[0];
    expect(rankExecutors(base)[0].suitable).toBe(false);
    expect(rankExecutors({ ...base, probes: new Map([[adapter.id, { ...probe, workspaceVerified: true }]]) })[0].suitable).toBe(true);
  });

  it("preserves the full prompt, durable route and real tool receipts without replaying a completed route", async () => {
    const directory = await mkdtemp(join(tmpdir(), "jw-adapter-"));
    try {
      const { runtime, calls } = fakeRuntime("completed");
      runtime.runner.start_route = () => undefined;
      runtime.runner.get_route_state = () => ({ status: "completed", completedSteps: 1, totalSteps: 1, changedFiles: ["calc.cjs"], executionEvidence: [{ runId: "r1", model: "local_openai:qwen3:8b", status: "completed", modelCalls: 3, tools: [{ name: "fs.read", success: true, path: "calc.cjs", output: "old" }, { name: "fs.patch", success: true, path: "calc.cjs" }, { name: "shell.exec", success: true, source: "package_process", script: "test", exitCode: 0 }] }] });
      const adapter = new JabberwockExecutor({ runtime: () => runtime, pickModel: async () => ({ provider: "local_openai", providerModelId: "qwen3:8b", displayName: "Qwen", runtimeId: "ollama", contextTokens: 8192 }) });
      const ctx = context(directory), tools: unknown[] = [], models: unknown[] = [];
      ctx.prompt = "Длинный контекст\n".repeat(1000) + "Последнее уточнение владельца";
      ctx.task.attempts = [{ n: 1, executor: adapter.id, startedAt: new Date().toISOString() }];
      ctx.checkpoint = async state => { ctx.task.executorState = { [adapter.id]: state }; };
      ctx.onToolCall = async call => { tools.push(call); };
      ctx.onModelCall = async call => { models.push(call); };
      const result = await adapter.run(ctx);
      expect(result).toMatchObject({ ok: true, model: "local_openai:qwen3:8b" });
      expect(calls.route[0]).toMatchObject({ autoStart: false, executionConfig: { routingMode: "fixed", model: "model://local_openai/qwen3:8b", routingPolicy: { allowPaid: false, subscriptionModels: "exclude" } } });
      const packet = ctx.task.executorState![adapter.id].inputPath as string;
      expect(await readFile(join(directory, packet), "utf8")).toContain("Последнее уточнение владельца");
      expect(tools).toHaveLength(3);
      expect(models).toHaveLength(3);
      await adapter.run(ctx);
      expect(calls.route).toHaveLength(1);
      expect(tools).toHaveLength(3);
      expect(models).toHaveLength(3);
    } finally { await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
  it("runs a one-step route in the project of the workspace and reports changed files", async () => {
    const { runtime, calls } = fakeRuntime("completed");
    const outcome = await new JabberwockExecutor({ runtime: () => runtime, pollMs: 1 }).run(context("C:/work/site"));
    expect(outcome).toMatchObject({ ok: true, provider: "jabberwock" });
    expect(outcome.summary).toContain("index.html");
    expect(calls.project).toHaveLength(0);
    expect(calls.task[0]).toMatchObject({ project_id: "p-existing", title: "Собрать страницу" });
    expect(calls.route[0]).toMatchObject({ taskId: "jt-1", executionConfig: { permissions: "read_write" }, steps: [{ acceptanceCriteria: ["Страница открывается"] }] });
  });

  it("returns a blocked route as a failure with its reason, and needs a workspace and a runtime", async () => {
    const { runtime } = fakeRuntime("blocked");
    const blocked = await new JabberwockExecutor({ runtime: () => runtime, pollMs: 1 }).run(context("C:/other"));
    expect(blocked.ok).toBe(false);
    expect(blocked.message).toContain("нужен выбор архитектуры");
    expect((await new JabberwockExecutor({ runtime: () => runtime }).run(context(undefined))).ok).toBe(false);
    expect(await new JabberwockExecutor({ runtime: () => undefined }).probe()).toMatchObject({ installed: false });
    // No execution evidence: nothing is proven about effects outside the workspace.
    expect(blocked.externalEffects).toBeUndefined();
  });

  // 14–18.11.2026: four Tove tasks stopped with only refused fs.read calls and parked as unknown_outcome for days.
  it("proves a stopped route touched nothing outside the workspace only when every tool is workspace-confined", async () => {
    const stopped = (tools: unknown[]) => {
      const { runtime } = fakeRuntime("blocked");
      runtime.runner.get_route_state = () => ({ status: "blocked", blockedReason: { blockedReason: "verification unknown" }, completedSteps: 0, totalSteps: 1, changedFiles: [],
        executionEvidence: [{ runId: "r1", model: "qwen3:8b", status: "completed", modelCalls: 1, tools }, { runId: "r2", model: "qwen3:8b", status: "completed", modelCalls: 3, tools: [] }] });
      return new JabberwockExecutor({ runtime: () => runtime, pollMs: 1 }).run(context("C:/other"));
    };
    expect((await stopped([])).externalEffects).toBe("none");
    expect((await stopped([{ name: "fs.read", success: false, error: "Path escapes project rootPath." }, { name: "fs.write", success: true }])).externalEffects).toBe("none");
    expect((await stopped([{ name: "fs.read", success: true }, { name: "shell.exec", success: false }])).externalEffects).toBeUndefined();
    expect((await stopped([{ success: true }])).externalEffects).toBeUndefined();
  });

  // 28.11.2026: the proof fixed calc.cjs and the test passed, but Jabberwock's own 8B verifier rejected it three times.
  it("hands the result to the Acceptor when only its own verifier stopped a route that did work and the task has machine checks", async () => {
    const run = async (code: string, opts: { checks?: unknown[]; tools?: unknown[] } = {}) => {
      const { runtime } = fakeRuntime("blocked"); const cancelled: string[] = []; let saved: Record<string, unknown> = {};
      runtime.runner.cancel_route = id => { cancelled.push(id); };
      runtime.runner.get_route_state = () => ({ status: "blocked", blockedReason: { code, blockedReason: "verifier said no" }, completedSteps: 0, totalSteps: 1, changedFiles: ["calc.cjs"],
        executionEvidence: [{ runId: "r1", model: "qwen3:8b", status: "completed", modelCalls: 2, tools: opts.tools ?? [{ name: "fs.patch", success: true }, { name: "shell.exec", success: true, exitCode: 0 }] }] });
      const ctx = context("C:/other");
      (ctx.task.spec as { checks?: unknown[] }).checks = opts.checks ?? [{ type: "tool_used", tool: "fs.patch" }, { type: "command", command: "node", args: ["test.cjs"] }];
      ctx.checkpoint = async (state: Record<string, unknown>) => { saved = state; };
      return { outcome: await new JabberwockExecutor({ runtime: () => runtime, pollMs: 1 }).run(ctx), cancelled, saved };
    };
    const handed = await run("verification_unknown");
    expect(handed.outcome).toMatchObject({ ok: true });
    expect(handed.outcome.summary).toContain("Решает Приёмщик");
    expect(handed.outcome.summary).toContain("calc.cjs");
    expect(handed.cancelled).toEqual(["route-1"]);
    expect(handed.saved.routeId).toBe("");
    expect((await run("max_attempts")).outcome.ok).toBe(true);
    // Only tool_used checks: nothing deterministic for the Acceptor to run.
    expect((await run("verification_unknown", { checks: [{ type: "tool_used", tool: "fs.read" }] })).outcome.ok).toBe(false);
    // The route did nothing.
    expect((await run("verification_unknown", { tools: [{ name: "fs.read", success: false }] })).outcome.ok).toBe(false);
    // A real external decision stays a stop.
    expect((await run("owner_decision")).outcome.ok).toBe(false);
  });

  it("is never picked by ranking unless the task names it", () => {
    const adapter = new JabberwockExecutor({ runtime: () => undefined });
    const base = { adapters: [adapter], probes: new Map(), policy: { allowedExecutors: ["local_route"] } } as never as Parameters<typeof rankExecutors>[0];
    const spec = { goal: "Проанализировать логи", requirements: { kind: "analysis" } };
    expect(rankExecutors({ ...base, spec } as never)[0]).toMatchObject({ executorId: "jabberwock", suitable: false });
    expect(rankExecutors({ ...base, spec: { ...spec, executor: "jabberwock" } } as never)[0]).toMatchObject({ executorId: "jabberwock", suitable: true });
  });
});
