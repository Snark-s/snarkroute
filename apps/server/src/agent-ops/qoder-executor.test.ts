import { describe, expect, it } from "vitest";
import { ClaudeCodeExecutor, CodexExecutor, OpenCodeExecutor, QoderExecutor, qoderResetsAt, qoderTools } from "./executors";
import { rankExecutors } from "./router";
import { QoderCliError, classifyQoderFailure, newQoderState, parseQoderLine, qoderRunArgs, resolveQoderCommand, type QoderRunRequest } from "../services/qoder-cli";

// 21.11.2026, owner: «Да, подключай». OpenCode's free DeepSeek hit its limit (20.11 11:42 UTC) and Codex/Claude were closed.
const task = (permissions: Record<string, unknown>, checks: unknown[] = []) => ({ id: "t-1", agentId: "a", attempts: [{ n: 1 }], spec: { goal: "x", permissions, checks } }) as never;
const context = (permissions: Record<string, unknown>) => ({ task: task(permissions), workdir: "C:/w", prompt: "Сделай", brief: "Бриф", env: {}, signal: new AbortController().signal,
  timeoutMs: 60_000, maxTurns: 10, log: () => undefined, onPid: () => undefined }) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const command = () => ({ command: "qodercli", prefix: [], source: "test" });

describe("Qoder CLI transport", () => {
  it("runs headless with stream-json in the workspace, without auto-update, with the contract's tool rules", () => {
    const args = qoderRunArgs({ workdir: "C:/w", allowedTools: ["Read", "Bash(pnpm test:*)"], disallowedTools: ["mcp_call"], tools: ["Read", "Bash"] });
    expect(args.slice(0, 6)).toEqual(["-p", "--output-format", "stream-json", "-w", "C:/w", "--no-session-persistence"]);
    expect(JSON.parse(args[args.indexOf("--settings") + 1])).toEqual({ general: { enableAutoUpdate: false } });
    expect(args[args.indexOf("--allowed-tools") + 1]).toBe("Read,Bash(pnpm test:*)");
    expect(args[args.indexOf("--disallowed-tools") + 1]).toBe("mcp_call");
    expect(args).not.toContain("--model");
    // No MCP servers of the owner's ~/.qoder; the variadic --tools comes last.
    expect(args[args.indexOf("--mcp-config") + 1]).toBe(JSON.stringify({ mcpServers: {} }));
    expect(args).toContain("--strict-mcp-config");
    expect(args.slice(args.indexOf("--tools"))).toEqual(["--tools", "Read", "Bash"]);
  });

  // Live 24.11.2026: Qoder 1.1.94 offers no web tools, and by default Agent, ImageGen/VideoGen, Cron, Workflow and MCP calls.
  it("gives the run only the contract's tools: reading always, editing with fileWrite, Bash with shell", () => {
    const tests = qoderTools(task({}, [{ type: "command", command: "pnpm", args: ["vitest"] }]));
    expect(tests.tools).toEqual(["Read", "Glob", "Grep", "Edit", "Write", "Bash"]);
    expect(tests.allowed).toEqual(expect.arrayContaining(["Read", "Edit", "Write", "Bash(pnpm test:*)", "Bash(pnpm:*)"]));
    expect(tests.allowed.some(tool => /^(LS|MultiEdit|WebFetch|WebSearch)$/.test(tool))).toBe(false);
    expect(tests.disallowed).toEqual(expect.arrayContaining(["mcp_call", "Agent"]));
    expect(qoderTools(task({ shell: "none", fileWrite: false, network: true })).tools).toEqual(["Read", "Glob", "Grep"]);
  });

  it("parses Claude-Code-style events: tool_use, the final result, credits and usage", () => {
    const state = newQoderState(), tools: string[] = [];
    parseQoderLine(JSON.stringify({ type: "system", subtype: "init", session_id: "s-1" }), state);
    parseQoderLine(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "a.ts" } }, { type: "text", text: "Готово" }] } }), state, event => { if (event.type === "tool") tools.push(event.tool); });
    parseQoderLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Итог", num_turns: 3, total_credits: 2, usage: { input_tokens: 100, output_tokens: 20 } }), state);
    expect(state).toMatchObject({ sessionId: "s-1", result: "Итог", turns: 3, credits: 2, input: 100, output: 20, isError: false });
    expect(tools).toEqual(["Edit"]);
  });

  it("classifies login and limit messages found in the 1.1.94 bundle, and reads the reset time when Qoder names it", () => {
    expect(classifyQoderFailure("Not logged in · Please run /login")).toBe("NOT_LOGGED_IN");
    expect(classifyQoderFailure("Billing daily count exceeded")).toBe("QUOTA");
    expect(classifyQoderFailure("User quota exhausted")).toBe("QUOTA");
    expect(classifyQoderFailure("429 Too Many Requests")).toBe("RATE_LIMITED");
    expect(qoderResetsAt("Access resets at 2026-11-25T00:00:00Z.", Date.parse("2026-11-24T10:00:00Z"))).toBe("2026-11-25T00:00:00.000Z");
    expect(qoderResetsAt("Billing daily count exceeded")).toBeUndefined();
  });

  it("finds the npm bundle and runs it through node, without a cmd shell", () => {
    const found = resolveQoderCommand({ APPDATA: "C:/AppData" }, path => path.replaceAll("\\", "/").endsWith("@qoder-ai/qodercli/bundle/qodercli.js"));
    expect(found).toMatchObject({ command: process.execPath });
    expect(resolveQoderCommand({}, () => false)).toBeUndefined();
  });
});

describe("QoderExecutor", () => {
  it("is discovered, not available, until the owner signs in; then available", async () => {
    expect(await new QoderExecutor({ command: () => undefined }).probe(true)).toMatchObject({ installed: false, authenticated: false });
    let loggedIn = false;
    const executor = new QoderExecutor({ command, status: async () => ({ version: "1.1.94", loggedIn, raw: {} }) });
    const before = await executor.probe();
    expect(before).toMatchObject({ installed: true, authenticated: false });
    expect(before.detail).toContain("qodercli login");
    loggedIn = true;
    expect(await executor.probe()).toMatchObject({ installed: true, authenticated: true });
  });

  it("passes Claude's tool rules, marks a run without shell as contained, and records Qoder's limit for the ledger", async () => {
    let seen: QoderRunRequest | undefined;
    const ok = await new QoderExecutor({ run: async request => { seen = request; return { text: "Итог", sessionId: "s", turns: 2, usage: { inputTokens: 1, outputTokens: 2 }, credits: 1, tools: [] }; } }).run(context({ shell: "none", network: false }));
    expect(ok).toMatchObject({ ok: true, summary: "Итог", externalEffects: "none", provider: "qoder" });
    expect(seen!.allowedTools).toContain("Read");
    expect(seen!.allowedTools.some(tool => tool.startsWith("Bash"))).toBe(false);
    expect(seen!.tools).not.toContain("Bash");
    expect(seen!.disallowedTools).toEqual(expect.arrayContaining(["mcp_call", "Agent"]));
    expect(seen!.prompt).toContain("Бриф");
    const capped = await new QoderExecutor({ run: async () => { throw new QoderCliError("QUOTA", "Billing daily count exceeded"); } }).run(context({ shell: "tests" }));
    expect(capped).toMatchObject({ ok: false, failureClass: "quota_exhausted" });
    expect(capped.message).toContain("время сброса Qoder не сообщил");
    expect(capped.externalEffects).toBeUndefined();
    expect((await new QoderExecutor({ run: async () => { throw new QoderCliError("NOT_LOGGED_IN", "Not logged in"); } }).run(context({ shell: "none" }))).failureClass).toBe("auth");
  });

  it("D-21: a strong goal step goes to Qoder while the subscriptions and OpenCode are closed", () => {
    const auth = async () => ({ installed: true, subscription: true, checkedAt: "now" }) as never;
    const adapters = [new CodexExecutor({ auth }), new ClaudeCodeExecutor({ auth }), new OpenCodeExecutor({ command: () => undefined }), new QoderExecutor({ command })];
    const probes = new Map(adapters.map(adapter => [adapter.id, { installed: true, authenticated: true, checkedAt: "now", source: "test" }]));
    const spec = { goal: "Шаг цели", workspace: "C:/w", permissions: { fileWrite: true, shell: "tests" }, requirements: { kind: "code_edit", quality: "high", qualityFallback: "free_cloud" },
      allowedExecutors: ["codex_cli", "claude_code", "opencode_cli", "qoder_cli"] };
    const ranked = rankExecutors({ spec, policy: { allowedExecutors: ["codex_cli", "claude_code"] }, adapters, probes, preference: "subscription",
      availability: (id: string) => ({ usable: !["codex_cli", "claude_code", "opencode_cli"].includes(id) }) } as never);
    expect(ranked[0]).toMatchObject({ executorId: "qoder_cli", suitable: true });
    expect(ranked[0].reasons.join(" ")).toContain("D-21");
  });
});
