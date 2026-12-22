import { describe, expect, it } from "vitest";
import { OpenCodeExecutor, openCodePermissions } from "./executors";
import { OpenCodeCliError, classifyOpenCodeFailure, newParseState, openCodeEnv, openCodeRunArgs, parseOpenCodeLine, resolveOpenCodeCommand, type OpenCodeRunRequest } from "../services/opencode-cli";

const task = (permissions: Record<string, unknown>, checks: unknown[] = []) => ({ id: "t-1", agentId: "a", attempts: [{ n: 1 }], spec: { goal: "x", permissions, checks } }) as never;
const effect = (rules: ReturnType<typeof openCodePermissions>, action: string, resource: string) =>
  [...rules].reverse().find(rule => (rule.action === "*" || rule.action === action) && new RegExp(`^${rule.resource.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`).test(resource))?.effect;

describe("OpenCode permissions from the task contract", () => {
  it("deny everything first, then open only what the contract grants", () => {
    const tests = openCodePermissions(task({}, [{ type: "command", command: "pnpm", args: ["vitest"] }]));
    expect(tests[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
    expect(effect(tests, "read", "src/a.ts")).toBe("allow");
    expect(effect(tests, "read", ".env")).toBe("deny");
    expect(effect(tests, "edit", "src/a.ts")).toBe("allow");
    expect(effect(tests, "shell", "pnpm vitest run")).toBe("allow");
    expect(effect(tests, "shell", "curl http://x")).toBe("deny");
    expect(effect(tests, "webfetch", "https://x")).toBe("deny");
    for (const action of ["external_directory", "subagent", "execute", "browser", "question"]) expect(effect(tests, action, "*")).toBe("deny");
  });

  it("follow shell none/workspace, fileWrite:false and network", () => {
    const none = openCodePermissions(task({ shell: "none", fileWrite: false, network: true }));
    expect(effect(none, "shell", "node x.js")).toBe("deny");
    expect(effect(none, "edit", "a.ts")).toBe("deny");
    expect(effect(none, "webfetch", "https://example.com")).toBe("allow");
    // Each search asks a person to approve it and `opencode run` cancels itself: 24 of 24 on this computer.
    expect(effect(none, "websearch", "anything")).toBe("deny");
    expect(effect(openCodePermissions(task({ shell: "workspace" })), "shell", "anything goes")).toBe("allow");
  });
});

describe("OpenCode CLI transport", () => {
  it("runs non-interactively with JSON events, a private server and the contract's rules in the environment", () => {
    expect(openCodeRunArgs({ model: "opencode/deepseek-v4.1-flash-free", title: "SnarkRoute t-1" })).toEqual(["run", "--standalone", "--format", "json", "--model", "opencode/deepseek-v4.1-flash-free", "--title", "SnarkRoute t-1", "--archived"]);
    const env = openCodeEnv({ workdir: "C:/w", rules: [{ action: "*", resource: "*", effect: "deny" }] }, {});
    expect(env.PWD).toBe("C:/w");
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({ permissions: [{ action: "*", resource: "*", effect: "deny" }] });
  });

  it("parses text, tools, tokens and errors from --format json", () => {
    const state = newParseState(), events: unknown[] = [];
    for (const line of [
      JSON.stringify({ type: "step_start", sessionID: "s-1", part: {} }),
      JSON.stringify({ type: "tool_use", sessionID: "s-1", part: { tool: "edit", state: { status: "completed", input: { path: "a.ts" }, output: "ok" } } }),
      JSON.stringify({ type: "text", sessionID: "s-1", part: { text: "Готово." } }),
      JSON.stringify({ type: "step_finish", sessionID: "s-1", part: { tokens: { input: 100, output: 20, reasoning: 5 }, cost: 0 } }),
      "not json"
    ]) parseOpenCodeLine(line, state, event => events.push(event));
    expect(state).toMatchObject({ sessionId: "s-1", texts: ["Готово."], input: 100, output: 25, steps: 1, tools: [{ tool: "edit", status: "completed" }] });
    parseOpenCodeLine(JSON.stringify({ type: "error", error: { type: "unknown", message: "429 Too Many Requests" } }), state);
    expect(classifyOpenCodeFailure(state.errors[0])).toBe("RATE_LIMITED");
    expect(classifyOpenCodeFailure("Model unavailable: opencode/x")).toBe("MODEL_UNAVAILABLE");
    expect(classifyOpenCodeFailure("Free usage limit reached. Connect a provider or subscribe to OpenCode Go")).toBe("FREE_LIMIT");
  });

  it("finds the npm package binary and runs it through node, without a cmd shell", () => {
    const found = resolveOpenCodeCommand({ APPDATA: "C:/AppData" }, path => path.replaceAll("\\", "/") === "C:/AppData/npm/node_modules/@opencode/cli/bin/opencode.cjs");
    expect(found).toMatchObject({ command: process.execPath });
    expect(found!.prefix[0].replaceAll("\\", "/")).toBe("C:/AppData/npm/node_modules/@opencode/cli/bin/opencode.cjs");
    expect(resolveOpenCodeCommand({}, () => false)).toBeUndefined();
    // The published 2.3.2 package ships a native binary.
    const native = resolveOpenCodeCommand({ APPDATA: "C:/AppData" }, path => path.replaceAll("\\", "/").endsWith("@opencode/cli/bin/opencode.exe"));
    expect(native!.command.replaceAll("\\", "/")).toBe("C:/AppData/npm/node_modules/@opencode/cli/bin/opencode.exe");
    expect(native!.prefix).toEqual([]);
  });
});

describe("OpenCodeExecutor", () => {
  const context = (permissions: Record<string, unknown>) => ({ task: task(permissions), workdir: "C:/w", prompt: "Сделай", brief: "Бриф", env: {}, signal: new AbortController().signal,
    timeoutMs: 60_000, maxTurns: 10, log: () => undefined, onPid: () => undefined }) as any; // eslint-disable-line @typescript-eslint/no-explicit-any

  it("tells a web task that only known addresses can be opened, and says nothing to the others", async () => {
    const prompts: string[] = [], run = async (request: OpenCodeRunRequest) => { prompts.push(request.prompt); return { text: "ok", sessionId: "s", usage: { inputTokens: 1, outputTokens: 1, steps: 1 } } as never; };
    const executor = new OpenCodeExecutor({ run });
    await executor.run(context({ network: true }));
    await executor.run(context({}));
    expect(prompts[0]).toMatch(/^Бриф\n\n---\n\nСделай[\s\S]*websearch is unavailable/);
    expect(prompts[1]).toBe("Бриф\n\n---\n\nСделай");
  });

  it("tells the owner the exact install command when the CLI is missing", async () => {
    const probe = await new OpenCodeExecutor({ command: () => undefined }).probe(true);
    expect(probe).toMatchObject({ installed: false, authenticated: false });
    expect(probe.detail).toContain("npm install -g @opencode/cli@latest");
  });

  it("does not keep a failed check: the next probe sees a CLI that answers now", async () => {
    let version: string | undefined;
    const executor = new OpenCodeExecutor({ command: () => ({ command: "opencode", prefix: [], source: "test" }), version: async () => version, env: () => ({}) });
    expect((await executor.probe()).installed).toBe(false);
    version = "opencode v2.3.2";
    expect(await executor.probe()).toMatchObject({ installed: true, authenticated: true });
  });

  it("needs no login for a free model and refuses a paid one", async () => {
    const command = () => ({ command: "opencode", prefix: [], source: "test" });
    const free = await new OpenCodeExecutor({ command, version: async () => "2.3.0", env: () => ({}) }).probe(true);
    expect(free).toMatchObject({ installed: true, authenticated: true, model: "opencode/deepseek-v4.1-flash-free" });
    const paid = await new OpenCodeExecutor({ command, version: async () => "2.3.0", model: () => "opencode/deepseek-v4.1-flash", env: () => ({}) }).probe(true);
    expect(paid.authenticated).toBe(false);
    expect((await new OpenCodeExecutor({ model: () => "anthropic/claude-sonnet" }).run(context({}))).failureClass).toBe("model_unavailable");
  });

  it("passes the contract's rules, reports tool calls, and marks a run without shell as contained", async () => {
    let seen: OpenCodeRunRequest | undefined;
    const executor = new OpenCodeExecutor({ run: async request => { seen = request; request.onEvent?.({ type: "tool", tool: "read", status: "completed", input: {} }); return { text: "Итог", sessionId: "s", usage: { inputTokens: 1, outputTokens: 2, steps: 1 }, costUsd: 0, tools: [] }; } });
    const calls: unknown[] = [];
    const outcome = await executor.run({ ...context({ shell: "none" }), onToolCall: async (call: unknown) => { calls.push(call); } } as never);
    expect(outcome).toMatchObject({ ok: true, summary: "Итог", externalEffects: "none", provider: "opencode" });
    expect(seen!.prompt).toContain("Бриф");
    expect(seen!.rules[0].effect).toBe("deny");
    expect(calls).toHaveLength(1);
    const limited = await new OpenCodeExecutor({ run: async () => { throw new OpenCodeCliError("RATE_LIMITED", "429"); } }).run(context({ shell: "tests" }));
    expect(limited).toMatchObject({ ok: false, failureClass: "rate_limited" });
    expect(limited.externalEffects).toBeUndefined();
    // The free limit names no reset: the ledger rechecks in about an hour and says the reset is unknown.
    const capped = await new OpenCodeExecutor({ run: async () => { throw new OpenCodeCliError("FREE_LIMIT", "Free usage limit reached."); } }).run(context({ shell: "tests" }));
    expect(capped).toMatchObject({ ok: false, failureClass: "quota_exhausted" });
    expect(Date.parse(capped.resetsAt!) - Date.now()).toBeGreaterThan(55 * 60_000);
    expect(capped.message).toContain("время сброса OpenCode не сообщает");
  });

  it("keeps failures contained when the task grants no shell", async () => {
    const unavailable = await new OpenCodeExecutor({ model: () => "anthropic/claude-sonnet" }).run(context({ shell: "none" }));
    expect(unavailable).toMatchObject({ ok: false, failureClass: "model_unavailable", externalEffects: "none" });

    const failed = await new OpenCodeExecutor({ run: async () => { throw new Error("transport failed"); } }).run(context({ shell: "none" }));
    expect(failed).toMatchObject({ ok: false, failureClass: "process", externalEffects: "none" });
  });
});
