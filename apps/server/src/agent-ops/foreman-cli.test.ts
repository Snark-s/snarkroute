import { describe, expect, it } from "vitest";
// The external-registry CLI is a dependency-free Node entry point shared with hooks.
// @ts-expect-error JavaScript entry point intentionally has no generated declarations.
import { foremanCli } from "../../../../scripts/foreman-registry.mjs";
import { foremanHookSettings } from "./executors";
import { claudeAgentArgs } from "../services/claude-code-cli";

function transport(state = "paused") {
  const calls: Array<{ url: URL; options: any }> = [];
  const fetch = async (url: URL, options: any) => { calls.push({ url, options }); return { ok: true, json: async () => ({ ok: true, state, prompt: "immutable criteria and earlier decisions", registry: [] }) }; };
  const env = { SNARKROUTE_AGENT_TOKEN: "controlled-fixture-token", SNARKROUTE_API_URL: "http://127.0.0.1:1", SNARKROUTE_TASK_ID: "t-fixture" };
  return { calls, fetch, env };
}
describe("Foreman external CLI protocol and Claude hook adapter", () => {
  it("reads --json --light and forwards all mutations to existing guarded APIs", async () => {
    const f = transport();
    for (const args of [["--json", "--light"], ["--set", "t-fixture", "priority=high"], ["--rank", "t-a", "t-b", "--by", "owner-board"], ["--comment", "t-fixture", "review note"], ["--accept", "t-fixture", "--quote", "owner words"], ["--skip", "t-fixture", "--why", "test only"], ["--set", "t-fixture", "status=doing"]]) await foremanCli(args, f.env, f.fetch);
    expect(f.calls.map(c => c.url.pathname)).toContain("/api/agent-ops/foreman");
    expect(f.calls.map(c => c.url.pathname)).toContain("/api/agent-ops/tasks/t-fixture/resume");
    expect(f.calls.every(c => c.options.headers["x-snarkroute-agent-token"] === f.env.SNARKROUTE_AGENT_TOKEN)).toBe(true);
    expect(f.calls.every(c => !c.options.headers["x-snarkroute-owner-session"])).toBe(true);
    expect(JSON.parse(f.calls[2].options.body).ids).toEqual(["t-a", "t-b"]);
  });
  it("does not turn --by owner-board into authority or send tokens off the computer", async () => {
    const f = transport();
    await expect(foremanCli(["--accept", "t", "--quote", "yes", "--by", "owner-board"], {}, f.fetch)).rejects.toThrow("credential");
    await expect(foremanCli(["--json"], { ...f.env, SNARKROUTE_API_URL: "https://example.com" }, f.fetch)).rejects.toThrow("local");
    expect(f.calls).toHaveLength(0);
  });
  it("rejects forced verification and contract changes", async () => {
    const f = transport("queued");
    await expect(foremanCli(["--set", "t", "status=verified"], f.env, f.fetch)).rejects.toThrow("cannot be forced");
    await expect(foremanCli(["--set", "t", "criteria=[]"], f.env, f.fetch)).rejects.toThrow("contracts");
  });
  it("restores the same task through native hook events without a Foreman inbox", async () => {
    const f = transport();
    const session = await foremanCli(["--hook", "session"], f.env, f.fetch, "{}");
    expect(session.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(session.hookSpecificOutput.additionalContext).toContain("earlier decisions");
    const stop = await foremanCli(["--hook", "stop"], f.env, f.fetch, "{}");
    expect(stop.systemMessage).toContain("claim, not acceptance"); expect(stop.decision).toBeUndefined();
    expect(f.calls.every(c => c.options.method === "GET")).toBe(true);
  });
  it("adds only the trusted hook settings while keeping user settings and MCP isolated", () => {
    const args = claudeAgentArgs({ model: "fixture" }, { workdir: ".", allowedTools: ["Read"], settings: foremanHookSettings() }, "brief.txt");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe(""); expect(args).toContain("--strict-mcp-config");
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
    expect(settings.hooks.SessionStart[0].hooks[0].command).toContain("foreman-registry.mjs");
    expect(settings.hooks.Stop[0].hooks[0].command).toContain("--hook stop");
  });
});
