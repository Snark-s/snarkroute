import { describe, expect, it } from "vitest";
import { planLocalRuntimeAdmission, type LocalRuntimeSnapshot } from "./local-runtime-supervisor";
import { classifyStudioTool, registerYue2StudioRuntime, StudioMemory, YUE2_STUDIO_MODEL, Yue2StudioGateway, type StudioCallResult, type StudioDeps, type StudioTool } from "./yue2-studio-mcp";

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

describe("the Studio's own memory between songs (28.12.2026: every second song was refused)", () => {
  registerYue2StudioRuntime();
  const admission = (usedMiB: number, residentMiB: number) => planLocalRuntimeAdmission("yue2_studio", {
    gpu: { name: "RTX 3080", totalMiB: 16384, usedMiB, freeMiB: 16176 - usedMiB, utilizationPercent: 0 }, memory: { totalMiB: 32620, usedMiB: 20000, freeMiB: 12620 },
    runtimes: [{ id: "yue2_studio", label: "YuE2 Studio", state: "ready", online: true, busy: false, resourceClaim: "resident", demand: "heavy", claimsOnStart: false, control: { canStart: false, canStop: false },
      residentModelIds: [YUE2_STUDIO_MODEL], residentVramMiB: { [YUE2_STUDIO_MODEL]: residentMiB } }]
  } as unknown as LocalRuntimeSnapshot, "workload", YUE2_STUDIO_MODEL);

  it("credits what the engine really holds and lets the next song in, with the numbers of that night", async () => {
    let held: number | undefined = 6629, now = 0;
    const memory = new StudioMemory(async () => held, () => now);
    expect(admission(8800, 0).allowed).toBe(false);
    expect(memory.recent()).toBe(0);
    // No baseline is needed: the Studio may have been open long before this server started.
    expect(await memory.measure()).toBe(6629);
    expect(admission(8800, memory.recent()).allowed).toBe(true);
    held = 40;
    expect(await memory.measure()).toBe(40);
    now = 61_000;
    expect(memory.recent()).toBe(0);
  });
  it("still refuses when another program has taken the card, and credits nothing when the size is unknown", async () => {
    let probe: () => Promise<number | undefined> = async () => 14000;
    const memory = new StudioMemory(() => probe());
    expect(await memory.measure()).toBe(7000);
    probe = async () => 4205;
    expect(admission(14000, await memory.measure()).allowed).toBe(false);
    probe = async () => undefined;
    expect(await memory.measure()).toBe(0);
    probe = async () => { throw new Error("no counters"); };
    expect(await memory.measure()).toBe(0);
  });
});
