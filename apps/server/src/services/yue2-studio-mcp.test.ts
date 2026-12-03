import { describe, expect, it } from "vitest";
import { classifyStudioTool, Yue2StudioGateway, type StudioCallResult, type StudioDeps, type StudioTool } from "./yue2-studio-mcp";

const ro = { readOnlyHint: true };
const tools: StudioTool[] = [
  { name: "studio_status", annotations: ro },
  { name: "studio_wait", annotations: ro },
  { name: "song_create", description: "Generate a song", annotations: {} },
  { name: "player_play", annotations: {} },
  { name: "library_song_delete", annotations: { destructiveHint: true } },
  { name: "models_download", annotations: { openWorldHint: true } },
  { name: "openrouter_complete", annotations: {} },
  { name: "ui_click", annotations: {} },
  { name: "journal_clear", annotations: {} }
];

describe("YuE2 Studio policy", () => {
  it.each([
    ["studio_status", "read"], ["player_play", "light"], ["song_create", "gpu"],
    ["library_song_delete", "blocked"], ["models_download", "blocked"], ["openrouter_complete", "blocked"],
    ["ui_click", "blocked"], ["journal_clear", "blocked"]
  ])("%s is %s", (name, kind) => {
    expect(classifyStudioTool(tools.find(t => t.name === name)!).kind).toBe(kind);
  });
  it("refuses a song through a paid OpenRouter model", () => {
    expect(classifyStudioTool(tools[2], { model: { provider: "openrouter", id: "x" } }).kind).toBe("blocked");
  });
});

function harness(opts: { denyLease?: boolean; busyRounds?: number } = {}) {
  const calls: string[] = [];
  let leases = 0, released = 0, busy = opts.busyRounds ?? 0;
  const deps: StudioDeps = {
    ensureRunning: async () => {},
    connect: async () => ({
      listTools: async () => tools,
      callTool: async (name): Promise<StudioCallResult> => {
        calls.push(name);
        if (name === "studio_wait") { const done = busy-- <= 0; return { content: [], structuredContent: { done } }; }
        return { content: [{ type: "text", text: `${name} ok` }] };
      },
      close: async () => {}
    }),
    lease: async (run) => {
      if (opts.denyLease) throw new Error("Компьютер нужен владельцу");
      leases++;
      try { return await run(); } finally { released++; }
    },
    delay: async () => {},
    now: () => 0
  };
  return { gateway: new Yue2StudioGateway(deps), calls, leases: () => leases, released: () => released };
}

describe("YuE2 Studio gateway", () => {
  it("reads without a lease", async () => {
    const h = harness();
    await h.gateway.call("studio_status");
    expect(h.leases()).toBe(0);
  });
  it("refuses blocked tools before calling the Studio", async () => {
    const h = harness();
    await expect(h.gateway.call("library_song_delete", { id: "1" })).rejects.toThrow(/владелец/);
    expect(h.calls).not.toContain("library_song_delete");
  });
  it("answers a GPU call at once and keeps the lease until the Studio is idle", async () => {
    const h = harness({ busyRounds: 2 });
    const result = await h.gateway.call("song_create", { lyrics: "la" });
    expect(result.policy.kind).toBe("gpu");
    expect(h.leases()).toBe(1);
    while (h.gateway.leaseHeld) await new Promise(r => setTimeout(r, 1));
    expect(h.calls.filter(c => c === "studio_wait")).toHaveLength(3);
    expect(h.released()).toBe(1);
  });
  it("reports a refused lease instead of starting GPU work", async () => {
    const h = harness({ denyLease: true });
    await expect(h.gateway.call("song_create", {})).rejects.toThrow(/владельцу/);
    expect(h.calls).not.toContain("song_create");
  });
  it("search returns the schema for few hits and the policy for each", async () => {
    const h = harness();
    const found = await h.gateway.search("song");
    expect(found.tools.map(t => t.name)).toEqual(["song_create", "library_song_delete"]);
    expect(found.tools[1].policy.kind).toBe("blocked");
  });
});
