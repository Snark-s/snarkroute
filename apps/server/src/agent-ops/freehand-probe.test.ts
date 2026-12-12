import { beforeEach, describe, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile: mock.execFile, spawn: vi.fn() }));
describe("Freehand Docker probes", () => {
  beforeEach(() => { vi.resetModules(); mock.execFile.mockReset(); });
  it("a failed launch is single-flight, named, cleaned only if owned, and backs off even on forced refresh", async () => {
    mock.execFile.mockImplementation((_exe: string, args: string[], _options: unknown, cb: Function) => {
      queueMicrotask(() => {
        if (args[0] === "run") cb(new Error("Docker timeout"), "", "");
        else if (args[0] === "inspect") cb(null, "created status", "");
        else cb(null, "ok", "");
      });
    });
    const { FreehandExecutor, freehandModels } = await import("./freehand-executor");
    const adapter = new FreehandExecutor();
    const results = await Promise.all(Array.from({ length: 10 }, () => adapter.probe(true)));
    expect(results.every(x => !x.installed)).toBe(true);
    await adapter.probe(true);
    await expect(freehandModels()).rejects.toThrow();
    const commands = mock.execFile.mock.calls.map(x => x[1] as string[]);
    expect(commands.filter(x => x[0] === "run")).toHaveLength(1);
    expect(commands.find(x => x[0] === "run")).toContain("snarkroute-freehand-probe-status");
    expect(commands.filter(x => x[0] === "rm")).toEqual([["rm", "snarkroute-freehand-probe-status"]]);
  });
  it("does not remove a running or unrelated container after a name collision", async () => {
    mock.execFile.mockImplementation((_exe: string, args: string[], _options: unknown, cb: Function) => {
      queueMicrotask(() => {
        if (args[0] === "run") cb(new Error("name conflict"), "", "");
        else if (args[0] === "inspect") cb(null, "running status", "");
        else cb(null, "ok", "");
      });
    });
    const { FreehandExecutor } = await import("./freehand-executor");
    await new FreehandExecutor().probe(true);
    expect(mock.execFile.mock.calls.some(x => x[1][0] === "rm")).toBe(false);
  });
  it("deduplicates simultaneous model lookups", async () => {
    mock.execFile.mockImplementation((_exe: string, _args: string[], _options: unknown, cb: Function) => queueMicrotask(() => cb(null, "gpt-test (Test model)", "")));
    const { freehandModels } = await import("./freehand-executor");
    const results = await Promise.all(Array.from({length: 10}, () => freehandModels()));
    expect(results.every(x => x[0]?.id === "gpt-test")).toBe(true);
    expect(mock.execFile).toHaveBeenCalledTimes(1);
  });
});
