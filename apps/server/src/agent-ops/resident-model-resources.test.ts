import { describe, it, expect } from "vitest";
import { ResourceDispatcher } from "./resources";
import { assessOwnerActivity, programsOfRuntime, type ActivitySample } from "./activity";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";

describe("resident model resource accounting", () => {
  const request = { holder: "task", agentId: "agent", purpose: "local tools", class: "heavy", origin: "agent", runtimeId: "ollama", modelId: "qwen3:8b", vramMiB: 8500 } as const;
  function dispatcher(residentVramMiB?: number, busy = false, free = 3000) {
    return new ResourceDispatcher({
      telemetry: async () => ({ gpu: { name: "GPU", totalMiB: 16384, usedMiB: 16384-free, freeMiB: free, utilizationPercent: 0 }, memory: { totalMiB: 65536, usedMiB: 10000, freeMiB: 55536 }, cpuCount: 16, capturedAt: new Date().toISOString() }),
      mode: async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "free", setAt: new Date().toISOString(), by: "owner" } }),
      ownerActivity: async () => ({ busy, confidence: "measured", reasons: busy ? ["owner render"] : [], signals: [] }),
      runtimeAdmission: async () => ({ allowed: true, requiresConfirmation: false, summary: "live runtime", blockers: [], warnings: [], residentVramMiB })
    });
  }
  it("subtracts only provider-confirmed resident VRAM of the requested model and keeps concurrency and owner reserves", async () => {
    const d=dispatcher(7500), first=await d.acquire(request);
    expect(first).toMatchObject({ granted: true, lease: { vramMiB: 1000, residentVramMiB: 7500 } });
    expect((await d.acquire({ ...request, holder: "other" })).granted).toBe(false);
    if(first.granted) expect(await d.continueLease(first.lease.id)).toMatchObject({ allowed: true });
    expect((await dispatcher(7500,true).acquire(request)).granted).toBe(false);
    expect((await dispatcher(7500,false,500).acquire(request)).granted).toBe(false);
  });
  it("the Studio's own load does not keep out its next song, but still holds back everything else", async () => {
    const songs: ActivitySample = { at: new Date().toISOString(), ok: true, totalCpuPercent: 10, renders: [], processes: [{ pid: 5, name: "yue-server", gpuPercent: 60, vramMiB: 4100, cpuPercent: 5 }] };
    const game = { ...songs, processes: [...songs.processes, { pid: 6, name: "obscuregame", gpuPercent: 70, vramMiB: 5000, cpuPercent: 5 }] };
    const ask = async (sample: ActivitySample, runtimeId: string) => {
      const d = new ResourceDispatcher({
        telemetry: async () => ({ gpu: { name: "GPU", totalMiB: 16384, usedMiB: 6300, freeMiB: 10084, utilizationPercent: 25 }, memory: { totalMiB: 65536, usedMiB: 10000, freeMiB: 55536 }, cpuCount: 16, capturedAt: new Date().toISOString() }),
        mode: async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "free", setAt: new Date().toISOString(), by: "owner" } }),
        ownerActivity: async context => assessOwnerActivity([sample], { ownerApps: [], ownProcessNames: ["ollama", ...programsOfRuntime(context.runtimeId)], heavyLeaseActive: context.heavyLeaseActive })
      });
      return d.acquire({ ...request, runtimeId, modelId: "m", vramMiB: 1000 });
    };
    expect((await ask(songs, "yue2_studio")).granted).toBe(true);
    expect(await ask(songs, "ollama")).toMatchObject({ granted: false, waitFor: "window", reason: expect.stringContaining("yue-server") });
    expect(await ask(game, "yue2_studio")).toMatchObject({ granted: false, waitFor: "window", reason: expect.stringContaining("obscuregame") });
  });
  it("does not treat unknown resident size or a negative report as free VRAM", async () => {
    expect((await dispatcher().acquire(request)).granted).toBe(false);
    expect((await dispatcher(-1).acquire(request)).granted).toBe(false);
  });
});
