import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { componentVersions, expandPath, findProcess, isRunningCode, readComponent, type ProcessInfo } from "./workshop-components";

const process = (command: string, startedAt: Date, extra: Partial<ProcessInfo> = {}): ProcessInfo => ({ pid: 1, startedAt: startedAt.toISOString(), command, ports: [], ...extra });

describe("versions of Workshop applications", () => {
  let dir: string;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  beforeEach(async () => { dir = await realpath(await mkdtemp(join(tmpdir(), "components-"))); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("finds the application by its registered port or its own command, not by an agent that mentions its folder", () => {
    const at = new Date();
    const app = process('C:\\py\\python.exe "Y:/Приложения/Tove/main.py"', at, { pid: 7 });
    expect(findProcess([process('node codex.js -C "Y:\\Приложения\\Tove"', at), app], "Y:\\Приложения\\Tove")?.pid).toBe(7);
    expect(findProcess([process("python Y:\\Приложения\\Tove-old\\main.py", at)], "Y:\\Приложения\\Tove")).toBeUndefined();
    expect(findProcess([process("python -m bridge", at, { pid: 9, ports: [8767] }), app], "Y:\\Приложения\\Tove", 8767)?.pid).toBe(9);
  });

  it("separates program files from data, tests and dependencies", () => {
    expect(["app/main.py", "src/a.ts"].every(isRunningCode)).toBe(true);
    expect(["data/state.py", "src/a.test.ts", "node_modules/x/i.js", "state.json", "docs/a.py"].some(isRunningCode)).toBe(false);
  });

  it("asks for a restart only when program code changed after the start", async () => {
    git(dir, "init", "-q", "-b", "main");
    await writeFile(join(dir, "main.py"), "1"); await writeFile(join(dir, "state.json"), "1"); await writeFile(join(dir, "pyproject.toml"), '[project]\nversion = "2.5"\n');
    git(dir, "add", "-A"); git(dir, "commit", "-qm", "one");
    await new Promise(done => setTimeout(done, 1100));
    const running = [process(`python "${join(dir, "main.py")}"`, new Date())], item = { id: "app", label: "App", path: dir };
    await new Promise(done => setTimeout(done, 1100));
    await writeFile(join(dir, "state.json"), "2"); git(dir, "commit", "-qam", "data only");
    expect(await readComponent(item, running)).toMatchObject({ version: "2.5", process: "running", restart: "no", localChanges: 0 });
    await writeFile(join(dir, "main.py"), "2");
    expect(await readComponent(item, running)).toMatchObject({ restart: "needed", localChanges: 1 });
    git(dir, "commit", "-qam", "code");
    expect(await readComponent(item, running)).toMatchObject({ restart: "needed", localChanges: 0, revision: git(dir, "rev-parse", "HEAD").slice(0, 12) });
    await new Promise(done => setTimeout(done, 1100));
    await writeFile(join(dir, "main.py"), "3");
    await new Promise(done => setTimeout(done, 1100));
    const relaunched = [process(`python "${join(dir, "main.py")}"`, new Date())];
    await new Promise(done => setTimeout(done, 1100));
    git(dir, "commit", "-qam", "the code that is already running");
    expect(await readComponent(item, relaunched)).toMatchObject({ restart: "no", localChanges: 0 });
    git(dir, "rm", "-q", "main.py");
    expect(await readComponent(item, relaunched)).toMatchObject({ restart: "needed" });
    expect(await readComponent(item, [])).toMatchObject({ process: "not_found", restart: "no" });
    expect(await readComponent(item, undefined)).toMatchObject({ process: "unknown", restart: "unknown" });
  }, 60_000);

  it("reads the manifest, reports a missing folder, and never borrows the revision of an outer repository", async () => {
    git(dir, "init", "-q", "-b", "main");
    await mkdir(join(dir, "deploy/snarkdeploy"), { recursive: true }); await mkdir(join(dir, "inner")); await writeFile(join(dir, "inner/run.py"), "1");
    git(dir, "add", "-A"); git(dir, "commit", "-qm", "one");
    await writeFile(join(dir, "service-endpoints.json"), JSON.stringify({ services: { web: { port: 9 } } }));
    await writeFile(join(dir, "deploy/snarkdeploy/manifest.json"), JSON.stringify({ variables: { BASE: { default: dir }, INNER: { default: "{{BASE}}/inner" } },
      components: [{ id: "snarkroute", path: "{{BASE}}" }, { id: "inner", label: "Inner", path: "{{INNER}}" }, { id: "gone", path: "{{BASE}}/gone" }], services: [{ component: "inner", registry_service: "web" }] }));
    const own = async () => ({ server: { state: "warning" as const, dirty: false, revision: "a" }, frontend: { state: "ok" as const, build: "b" }, packages: { state: "ok" as const, stale: [], checked: 1 } });
    const { components } = await componentVersions(dir, { env: {}, own, startedAt: "2026-12-22T10:00:00.000Z",
      processes: async () => [process("python -m inner", new Date(Date.now() + 60_000), { ports: [9] })] });
    expect(components).toMatchObject([{ id: "snarkroute", process: "running", restart: "needed", reason: "исходники сервера новее запущенных" }, { id: "inner", process: "running", restart: "no" }, { id: "gone", installed: false }]);
    expect(components[1]!.revision).toBeUndefined();
    expect(JSON.stringify(components)).not.toContain("python");
    expect(expandPath("{{INNER}}", { BASE: { default: "/a" }, INNER: { default: "{{BASE}}/b" } }, { BASE: dir })).toBe(join(dir, "b"));
  }, 60_000);
});
