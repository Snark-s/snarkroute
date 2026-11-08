import { mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runForemanProbe, foremanRegistry, proofSnapshot } from "./foreman";
import { normalizeSpec } from "./tasks";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function project() { const dir = await mkdtemp(join(tmpdir(), "foreman-probes-")); dirs.push(dir); await mkdir(join(dir, "src")); return dir; }

describe("Foreman 2.4 probes in the shared Acceptor", () => {
  it("runs the pinned upstream checker and its negative controls", async () => {
    const dir = await project(); await writeFile(join(dir, "src", "app.py"), "def ready(): pass\n");
    const result = await runForemanProbe({ type: "foreman", probe: "grep:src/app.py:def ready" }, dir);
    expect(result.ok).toBe(true); expect(result.source).toContain("Foreman 2.4"); expect(result.content).toContain('"control_ok":true');
    expect((await runForemanProbe({ type: "foreman", probe: "nogrep:src/app.py:TODO" }, dir)).ok).toBe(true);
  });
  it("keeps unknown, missing and stale distinct and never accepts an unavailable check", async () => {
    const dir = await project(); await writeFile(join(dir, "report.txt"), "ok");
    expect((await runForemanProbe({ type: "foreman", probe: "fresh:report.txt:src/*.py" }, dir)).detail).toContain("unknown");
    expect((await runForemanProbe({ type: "foreman", probe: "file:missing.txt" }, dir)).ok).toBe(false);
    expect((await runForemanProbe({ type: "foreman", probe: "grep:report.txt:[" }, dir)).detail).toContain("unknown");
    expect((await runForemanProbe({ type: "foreman", probe: "cmd:echo bypass" }, dir)).ok).toBe(false);
  });
  it("uses upstream fresh ordering and content stamps", async () => {
    const dir = await project(); await writeFile(join(dir, "src", "app.py"), "first");
    await new Promise(resolve => setTimeout(resolve, 25)); await writeFile(join(dir, "report.txt"), "ok");
    const check = { type: "foreman" as const, probe: "fresh:report.txt:src/*.py" };
    expect((await runForemanProbe(check, dir)).ok).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 25)); await writeFile(join(dir, "src", "app.py"), "second");
    expect((await runForemanProbe(check, dir)).ok).toBe(false);
  });
  it("rejects traversal, absolute paths, network and shell probes", async () => {
    const dir = await project();
    for (const probe of ["file:../outside", "file:C:/Windows/win.ini", "get:http://localhost", "cmd:whoami"]) {
      expect((await runForemanProbe({ type: "foreman", probe }, dir)).ok).toBe(false);
    }
  });
  it("validates enrollment without changing existing contracts", () => {
    expect(normalizeSpec({ goal: "old contract" }).foreman).toBeUndefined();
    expect(() => normalizeSpec({ goal: "new contract", foreman: { regressionIntervalMs: 1 } })).toThrow();
    expect(() => normalizeSpec({ goal: "new contract", checks: [{ type: "foreman", probe: "cmd:echo bypass" }] })).toThrow();
  });
  it("hashes sources, including edits with preserved timestamps, within the workspace", async () => {
    const dir = await project(); await writeFile(join(dir, "src", "app.py"), "first");
    const task: any = { workdir: dir, spec: { foreman: { sources: ["src/app.py"] }, checks: [] } };
    const before = await proofSnapshot(task), info = await stat(join(dir, "src", "app.py")); await writeFile(join(dir, "src", "app.py"), "other");
    await utimes(join(dir, "src", "app.py"), info.atime, info.mtime);
    expect(await proofSnapshot(task)).not.toEqual(before);
    task.spec.foreman.sources = ["../outside"]; await expect(proofSnapshot(task)).rejects.toThrow();
    expect(await readFile(join(dir, "src", "app.py"), "utf8")).toBe("other");
  });
  it("refuses outside-workspace links before reading or expanding a probe", async () => {
    const dir = await project(), outside = await project(); await writeFile(join(outside, "secret.txt"), "fixture outside");
    const link = join(dir, "linked"); await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
    try {
      expect((await runForemanProbe({ type: "foreman", probe: "file:linked/secret.txt" }, dir)).ok).toBe(false);
      expect((await runForemanProbe({ type: "foreman", probe: "file:linked/**/*.txt" }, dir)).ok).toBe(false);
    } finally { await unlink(link); }
  });
  it("projects stable task ids and separates technical verification from owner acceptance", () => {
    const task: any = { id: "t-20261108-12345678", title: "Shared task", state: "verified", priority: 50, createdAt: "2026-11-08", updatedAt: "2026-11-08", spec: { goal: "Original request", checks: [], foreman: {} }, contract: { originalGoal: "Original request", criteria: [] }, attempts: [], reviews: [], foreman: { status: "current" } };
    const row = foremanRegistry([task]).registry[0];
    expect(row.id).toBe(task.id); expect(row.status).toBe("verified"); expect(row._check).toBe("done"); expect(row.accepted).toBeUndefined();
    task.foreman.status = "regressed"; expect(foremanRegistry([task]).registry[0]._check).not.toBe("done");
  });
});
