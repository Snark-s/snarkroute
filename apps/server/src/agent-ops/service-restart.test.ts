import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ServiceRestart } from "./service-restart";
import type { AgentIdentity, AgentTask } from "./types";

// D-19, 13.11.2026: merged code waited for the owner's restart (the launcher refused agents) while he asked for none.
const who = (id: string, kind: AgentIdentity["kind"] = "mcp") => ({ id, kind, label: id, policy: {} } as unknown as AgentIdentity);
async function setup(tasks: AgentTask[] = [], grant: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "restart-"));
  await writeFile(join(dir, "grant.json"), JSON.stringify({ allowedAgents: ["mcp:claude-code"], decision: "D-19", ...grant }));
  let now = Date.parse("2026-11-13T09:00:00Z");
  const restart = { snarkroute: vi.fn(async () => ({ operation: "restart" })), snarkbridge: vi.fn(async () => ({ running: true })) };
  const service = new ServiceRestart({ grantFile: join(dir, "grant.json"), journalFile: join(dir, "journal.jsonl"), tasks: () => tasks, restart, now: () => now });
  return { service, restart, advance: (ms: number) => { now += ms; } };
}

describe("agents restart SnarkRoute and SnarkBridge (D-19)", () => {
  it("an allowed agent restarts with a logged reason; another agent and an empty reason are refused", async () => {
    const { service, restart } = await setup();
    await expect(service.restart(who("mcp:claude-code"), "snarkroute", "load merged commit 2614bc58")).resolves.toMatchObject({ ok: true, service: "snarkroute" });
    expect(restart.snarkroute).toHaveBeenCalledOnce();
    await expect(service.restart(who("app:buzha", "app"), "snarkbridge", "because")).rejects.toMatchObject({ code: "RESTART_NOT_GRANTED" });
    await expect(service.restart(who("mcp:claude-code"), "snarkbridge", " ")).rejects.toMatchObject({ code: "RESTART_REASON_REQUIRED" });
    expect((await service.journal()).map(entry => [entry.agentId, entry.outcome])).toEqual([["mcp:claude-code", "started"]]);
  });

  it("D-36: the Workshop's own restart keeps the pace of an agent and can ask beforehand", async () => {
    const { service } = await setup();
    expect(await service.autoRefusal()).toBeUndefined();
    await service.autoRestart("Автоперенос проверенных задач (D-36)");
    expect((await service.journal()).at(-1)).toMatchObject({ agentId: "system:auto-integration", outcome: "started" });
    expect(await service.autoRefusal()).toContain("5 минут"); expect(await service.journal()).toHaveLength(1);
    await expect(service.autoRestart("ещё раз подряд")).rejects.toMatchObject({ code: "RESTART_TOO_SOON" });
  });

  it("the owner needs no grant", async () => {
    const { service } = await setup();
    await expect(service.restart(who("owner", "owner"), "snarkbridge", "owner asked")).resolves.toMatchObject({ ok: true });
  });

  it("an external action in flight blocks the restart", async () => {
    const { service, restart } = await setup([{ id: "t-send", effects: [{ state: "started" }] } as unknown as AgentTask]);
    await expect(service.restart(who("mcp:claude-code"), "snarkbridge", "reload bridge")).rejects.toMatchObject({ code: "RESTART_EFFECT_IN_FLIGHT" });
    expect(restart.snarkbridge).not.toHaveBeenCalled();
    expect((await service.journal())[0]).toMatchObject({ outcome: "refused" });
  });

  it("a started receipt left in a cancelled task does not block the restart", async () => {
    const { service, restart } = await setup([{ id: "t-old", state: "cancelled", effects: [{ state: "started" }] } as unknown as AgentTask]);
    await service.restart(who("mcp:claude-code"), "snarkbridge", "reload bridge");
    expect(restart.snarkbridge).toHaveBeenCalled();
  });

  it("one restart per service per 5 minutes, at most 8 a day", async () => {
    const { service, advance } = await setup();
    await service.restart(who("mcp:claude-code"), "snarkroute", "first restart");
    await expect(service.restart(who("mcp:claude-code"), "snarkroute", "again at once")).rejects.toMatchObject({ code: "RESTART_TOO_SOON" });
    await expect(service.restart(who("mcp:claude-code"), "snarkbridge", "the other service")).resolves.toMatchObject({ ok: true });
    for (let n = 0; n < 6; n++) { advance(6 * 60_000); await service.restart(who("mcp:claude-code"), "snarkroute", `restart ${n}`); }
    advance(6 * 60_000);
    await expect(service.restart(who("mcp:claude-code"), "snarkroute", "ninth today")).rejects.toMatchObject({ code: "RESTART_DAILY_LIMIT" });
  });

  it("the owner raises the daily limit for a named agent until a date; others and later days keep 8", async () => {
    const agents = ["mcp:claude-code", "mcp:other"], fill = async (kit: Awaited<ReturnType<typeof setup>>, count: number) => {
      for (let n = 0; n < count; n++) { await kit.service.restart(who("mcp:claude-code"), "snarkroute", `restart ${n}`); kit.advance(6 * 60_000); }
    };
    const raised = (value: unknown) => setup([], { allowedAgents: agents, raisedLimit: value });
    const kit = await raised({ perDay: 12, agents: ["mcp:claude-code"], until: "2026-11-14T00:00:00Z" });
    await fill(kit, 8);
    await expect(kit.service.restart(who("mcp:other"), "snarkroute", "not named")).rejects.toMatchObject({ code: "RESTART_DAILY_LIMIT" });
    await fill(kit, 4);
    await expect(kit.service.restart(who("mcp:claude-code"), "snarkroute", "thirteenth")).rejects.toMatchObject({ code: "RESTART_DAILY_LIMIT" });
    const huge = await raised({ perDay: 1000, agents: ["mcp:claude-code"], until: "2026-11-14T00:00:00Z" });
    await fill(huge, 24);
    await expect(huge.service.restart(who("mcp:claude-code"), "snarkroute", "never above 24")).rejects.toMatchObject({ code: "RESTART_DAILY_LIMIT" });
    for (const value of [{ perDay: 24, agents: ["mcp:claude-code"], until: "2026-11-13T09:30:00Z" }, { perDay: 24, agents: ["mcp:claude-code"], until: "soon" }, { perDay: "24", agents: ["mcp:claude-code"], until: "2026-11-14T00:00:00Z" }]) {
      const plain = await raised(value);
      await fill(plain, 8);
      await expect(plain.service.restart(who("mcp:claude-code"), "snarkroute", "ninth")).rejects.toMatchObject({ code: "RESTART_DAILY_LIMIT" });
    }
  });

  it("the owner's button is neither limited by the daily ceiling nor counted in it", async () => {
    const { service, advance } = await setup();
    for (let n = 0; n < 10; n++) { await service.restart(who("owner", "owner"), "snarkroute", `button ${n}`); advance(6 * 60_000); }
    for (let n = 0; n < 8; n++) { await service.restart(who("mcp:claude-code"), "snarkroute", `agent ${n}`); advance(6 * 60_000); }
    await expect(service.restart(who("mcp:claude-code"), "snarkroute", "ninth")).rejects.toMatchObject({ code: "RESTART_DAILY_LIMIT" });
    await expect(service.restart(who("owner", "owner"), "snarkroute", "still mine")).resolves.toMatchObject({ ok: true });
  });

  it("the SnarkBridge watch does not spend the agents' daily budget but keeps the in-flight guard", async () => {
    const { service, restart, advance } = await setup();
    for (let n = 0; n < 10; n++) { await service.watchRestart(`no answer ${n}`); advance(30 * 60_000); }
    expect(restart.snarkbridge).toHaveBeenCalledTimes(10);
    await expect(service.restart(who("mcp:claude-code"), "snarkroute", "agents keep their budget")).resolves.toMatchObject({ ok: true });
    const busy = await setup([{ id: "t-send", state: "running", effects: [{ state: "started" }] } as unknown as AgentTask]);
    await expect(busy.service.watchRestart("no answer")).rejects.toMatchObject({ code: "RESTART_EFFECT_IN_FLIGHT" });
  });

  it("a failed restart is logged as failed", async () => {
    const { service, restart } = await setup();
    restart.snarkbridge.mockRejectedValueOnce(new Error("watchdog busy"));
    await expect(service.restart(who("mcp:claude-code"), "snarkbridge", "reload bridge")).rejects.toMatchObject({ code: "RESTART_FAILED" });
    expect((await service.journal())[0]).toMatchObject({ outcome: "failed", detail: "watchdog busy" });
  });
});
