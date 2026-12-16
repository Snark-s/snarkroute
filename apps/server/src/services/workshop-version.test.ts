import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { compareSources, packageBuilds } from "./workshop-version";
import { operationDiagnostics } from "./sentinel-operations";
import type { AgentTask } from "../agent-ops/types";

async function file(root: string, path: string, at: number, text = "x") {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
  await utimes(join(root, path), at / 1000, at / 1000);
}

describe("workspace package builds", () => {
  it("flags a dist older than its sources, follows workspace dependencies and never builds", async () => {
    const root = await mkdtemp(join(tmpdir(), "workshop-packages-"));
    try {
      const old = Date.parse("2026-12-12T17:37:00Z");
      const edit = Date.parse("2026-12-16T14:44:00Z");
      const pkg = (name: string, deps: Record<string, string> = {}, main = "dist/index.js") =>
        JSON.stringify({ name: "@snarkroute/" + name, main, dependencies: deps });
      await file(root, "apps/server/package.json", old, JSON.stringify({ dependencies: {
        "@snarkroute/kie": "workspace:*", "@snarkroute/fresh": "workspace:*", fastify: "^4" } }));
      // Regression: kie sources changed on 16 December while dist was built on 12 December.
      await file(root, "packages/adapters/kie/package.json", old, pkg("kie", { "@snarkroute/core": "workspace:*" }));
      await file(root, "packages/adapters/kie/src/index.ts", edit);
      await file(root, "packages/adapters/kie/dist/index.js", old);
      await file(root, "packages/fresh/package.json", old, pkg("fresh"));
      await file(root, "packages/fresh/src/index.ts", old);
      await file(root, "packages/fresh/src/index.test.ts", edit);
      await file(root, "packages/fresh/dist/index.js", edit - 1000);
      // Incremental tsc may rewrite only changed files: the newest dist file decides.
      await file(root, "packages/fresh/dist/other.js", old);
      await file(root, "packages/core/package.json", old, pkg("core"));
      await file(root, "packages/core/src/index.ts", old);
      await file(root, "packages/unused/package.json", old, pkg("unused"));
      await file(root, "packages/unused/src/index.ts", edit);
      expect(await packageBuilds(root)).toEqual({ state: "warning", stale: ["core", "kie"], checked: 3 });
      await file(root, "packages/core/dist/index.js", edit);
      await file(root, "packages/adapters/kie/dist/index.js", edit + 1000);
      expect(await packageBuilds(root)).toEqual({ state: "ok", stale: [], checked: 3 });
      await rm(join(root, "packages/core"), { recursive: true });
      expect(await packageBuilds(root)).toEqual({ state: "unknown" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Workshop diagnostics", () => {
  it("distinguishes changed inputs from missing stamps", () => {
    const hash = "a".repeat(64);
    expect(compareSources(hash, hash)).toBe("ok");
    expect(compareSources(hash, "b".repeat(64))).toBe("warning");
    expect(compareSources(hash)).toBe("unknown");
    expect(compareSources("manual", "manual")).toBe("unknown");
  });
  it("reports only counts, ignores heartbeat timestamps and keeps manual work out of stalled tasks", () => {
    const now = Date.parse("2026-12-15T02:00:00Z");
    const task = { title: "private", attempts: [{ startedAt: "2026-12-15T00:00:00Z" }],
      state: "running", updatedAt: new Date(now).toISOString() } as AgentTask;
    const report = operationDiagnostics({
      tasks: [task, { ...task, state: "unknown_outcome" }, { ...task, state: "paused" }],
      incomplete: false, locks: [{ state: "suspect" }], jobs: [{ lastOk: false }, { lastOk: true }],
    }, now);
    expect(report).toMatchObject({ queue: { state: "warning", stalled: 1, uncertain: 1, running: 1 },
      locks: { state: "warning", suspect: 1 }, schedules: { state: "warning", failed: 1 } });
    expect(JSON.stringify(report)).not.toContain("private");
    expect(operationDiagnostics(undefined, now).queue.state).toBe("unknown");
    expect(operationDiagnostics({ tasks: [], locks: [], jobs: [], incomplete: true }, now).queue.state).toBe("warning");
  });
});
