import { describe, expect, it } from "vitest";
import { JabberwockExecutor } from "./jabberwock-executor";
import { ClaudeCodeExecutor, CodexExecutor, claudeAllowedTools, claudeDisallowedTools } from "./executors";
import { rankExecutors } from "./router";
import { codexAgentExecArgs } from "../services/codex-cli";

// 18.11.2026: Tove's research tasks ("≥3 sources with URL") went to Jabberwock's local model, which has no web tool,
// and failed every time; Codex and Claude had web search switched off even with network permission.
describe("tasks that need the live web", () => {
  const auth = async () => ({ installed: true, subscription: true, checkedAt: new Date().toISOString() }) as never;
  const adapters = [new JabberwockExecutor({ runtime: () => undefined }), new CodexExecutor({ auth }), new ClaudeCodeExecutor({ auth })];
  const base = { adapters, probes: new Map([["jabberwock", { workspaceVerified: true }]]), policy: { allowedExecutors: ["local_route", "codex_cli", "claude_code"] } };
  const rank = (spec: Record<string, unknown>) =>
    Object.fromEntries(rankExecutors({ ...base, spec: { goal: "Исследовать рынок", workspace: "C:/w", ...spec } } as never).map(c => [c.executorId, c]));

  it("go only to executors with web access, and only with network permission", () => {
    const web = rank({ requirements: { kind: "analysis", web: true }, permissions: { fileWrite: true, shell: "none", network: true } });
    expect(web.jabberwock).toMatchObject({ suitable: false });
    expect(web.jabberwock.reasons.join(" ")).toContain("нет веб-поиска");
    expect(web.codex_cli.suitable).toBe(true);
    expect(web.claude_code.suitable).toBe(true);
    const noNetwork = rank({ requirements: { kind: "analysis", web: true }, permissions: { fileWrite: true, shell: "none", network: false } });
    expect(noNetwork.codex_cli.suitable).toBe(false);
    expect(noNetwork.codex_cli.reasons.join(" ")).toContain("сеть задаче не разрешена");
    // Without the requirement nothing changes for the local shell.
    expect(rank({ requirements: { kind: "analysis" }, permissions: { fileWrite: true, shell: "none", network: true } }).jabberwock.suitable).toBe(true);
  });

  it("get web tools from Codex and Claude only with network permission", () => {
    const task = (network: boolean) => ({ spec: { goal: "x", permissions: { fileWrite: true, shell: "none", network } } }) as never;
    expect(claudeAllowedTools(task(true))).toEqual(expect.arrayContaining(["WebSearch", "WebFetch"]));
    expect(claudeDisallowedTools(task(true))).toEqual(["Task"]);
    expect(claudeAllowedTools(task(false))).not.toContain("WebSearch");
    expect(claudeDisallowedTools(task(false))).toEqual(["WebFetch", "WebSearch", "Task"]);
    const args = (network: boolean) => codexAgentExecArgs({ model: undefined } as never, { workdir: "C:/w", network, readOnly: false, shell: false } as never).join(" ");
    expect(args(true)).toContain('web_search="live"');
    expect(args(false)).toContain('web_search="disabled"');
  });
});
