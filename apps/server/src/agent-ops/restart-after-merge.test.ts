import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { preloadRestartPath } from "../server";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

/** A running process whose lazily loaded module is replaced on disk by a version that needs a newer neighbour. */
async function mergeUnderRunningProcess(preload: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "restart-merge-")); dirs.push(dir);
  await writeFile(join(dir, "package.json"), '{"type":"module"}');
  await writeFile(join(dir, "paths.ts"), "export const oldPath: number = 1;");
  await writeFile(join(dir, "restart.ts"), 'import { oldPath } from "./paths"; export const restart = () => oldPath;');
  await writeFile(join(dir, "main.ts"), `import { oldPath } from "./paths"; import { writeFileSync } from "node:fs";
${preload ? 'await import("./restart");' : ""}
writeFileSync(new URL("./paths.ts", import.meta.url), "export const newPath: number = 2;");
writeFileSync(new URL("./restart.ts", import.meta.url), 'import { newPath } from "./paths"; export const restart = () => newPath;');
console.log(oldPath, await import("./restart").then(m => "restarted " + m.restart(), () => "restart unavailable"));`);
  const tsx = createRequire(import.meta.url).resolve("tsx/cli");
  return (await promisify(execFile)(process.execPath, [tsx, "main.ts"], { cwd: dir })).stdout.trim();
}

describe("restart after newer code is merged under a running server", () => {
  it("is lost when the restart path is first loaded after the merge, and kept when it was preloaded", async () => {
    expect(await mergeUnderRunningProcess(false)).toBe("1 restart unavailable");
    expect(await mergeUnderRunningProcess(true)).toBe("1 restarted 1");
  }, 60_000);

  it("the server preloads the whole restart path once it is up", async () => {
    await expect(preloadRestartPath()).resolves.toBeUndefined();
    const server = await readFile(new URL("../server.ts", import.meta.url), "utf8");
    expect(server).toContain("Promise.allSettled([listening, agentOpsInstance()]).then(preloadRestartPath)");
  }, 60_000);
});
