import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { componentVersions, expandPath, findProcess, isRunningCode, readComponent, registryDrift, serviceApi, type ProcessInfo } from "./workshop-components";
import { repoRoot } from "../server-paths";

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

  it("tells the commit a process loaded from the commit on disk, and says nothing when Git cannot know", async () => {
    git(dir, "init", "-q", "-b", "main"); await writeFile(join(dir, "main.py"), "1"); git(dir, "add", "-A"); git(dir, "commit", "-qm", "one");
    const first = git(dir, "rev-parse", "HEAD").slice(0, 12), before = new Date(Date.now() - 3600_000);
    await new Promise(done => setTimeout(done, 1200));
    const started = new Date();
    await new Promise(done => setTimeout(done, 1200));
    await writeFile(join(dir, "main.py"), "2"); git(dir, "commit", "-qam", "two");
    const item = { id: "app", label: "App", path: dir }, command = `python "${join(dir, "main.py")}"`;
    const value = await readComponent(item, [process(command, started)]);
    expect(value).toMatchObject({ runningRevision: first, restart: "needed" });
    expect(value.revision).not.toBe(first);
    expect((await readComponent(item, [process(command, before)])).runningRevision).toBeUndefined();
  }, 30_000);

  it("compares a build with its sources only where there is a build", async () => {
    const at = (name: string, seconds: number) => utimes(join(dir, name), seconds, seconds), item = { id: "app", label: "App", path: dir };
    await mkdir(join(dir, "src")); await mkdir(join(dir, "dist"));
    for (const name of ["src/a.ts", "src/a.test.ts", "dist/a.js"]) await writeFile(join(dir, name), "1");
    await at("src/a.ts", 1000); await at("dist/a.js", 2000); await at("src/a.test.ts", 3000);
    expect((await readComponent(item, [])).builtAt).toBeUndefined();
    await writeFile(join(dir, "package.json"), JSON.stringify({ version: "1.0.0", scripts: { build: "tsc" } }));
    expect(await readComponent(item, [])).toMatchObject({ builtAt: new Date(2000_000).toISOString(), rebuild: "no" });
    await at("src/a.ts", 2500);
    expect(await readComponent(item, [])).toMatchObject({ rebuild: "needed" });
  });

  it("checks a registered service by identity and API version", async () => {
    const service = { port: 9, protocol: "http", healthPath: "/health", apiVersion: 1, identity: { field: "service", value: "tove" } };
    const reply = (body: unknown, ok = true) => (async () => new Response(JSON.stringify(body), { status: ok ? 200 : 503 })) as unknown as typeof fetch;
    expect(await serviceApi(service, reply({ service: "tove", apiVersion: 1 }))).toEqual({ state: "ok", expected: 1, actual: 1 });
    expect(await serviceApi(service, reply({ service: "tove", apiVersion: 2 }))).toEqual({ state: "mismatch", expected: 1, actual: 2 });
    expect(await serviceApi(service, reply({ service: "another" }))).toEqual({ state: "mismatch", expected: 1 });
    expect(await serviceApi(service, reply({ service: "tove" }, false))).toEqual({ state: "silent", expected: 1 });
    expect(await serviceApi(service, (async () => { throw new Error("refused"); }) as unknown as typeof fetch)).toEqual({ state: "silent", expected: 1 });
    expect(await serviceApi({ port: 9, protocol: "tcp" })).toBeUndefined();
  });

  it("finds contradictions between the lists of applications and reads the real ones", async () => {
    await mkdir(join(dir, "deploy/snarkdeploy"), { recursive: true }); await mkdir(join(dir, "Tove")); await mkdir(join(dir, "Old"));
    const manifest = (path: string, service = "tove") => writeFile(join(dir, "deploy/snarkdeploy/manifest.json"), JSON.stringify({ variables: {}, components: [{ id: "tove", path: join(dir, path) }], services: [{ component: "tove", registry_service: service }] }));
    const endpoints = (value: object) => writeFile(join(dir, "service-endpoints.json"), JSON.stringify(value));
    await manifest("Tove"); await endpoints({ services: { tove: { port: 4890 } }, paths: { tove: "Tove" } });
    expect(await registryDrift(dir, { tove: 4890 })).toEqual({ state: "ok", problems: [] });
    await manifest("Old", "gone"); await endpoints({ services: { tove: { port: 4890 }, twin: { port: 4890 } }, paths: { tove: "Tove", lost: "Lost" } });
    const drift = await registryDrift(dir, { tove: 4999, buzha: 1 });
    expect(drift.state).toBe("warning");
    for (const text of ["службу gone", "Порт 4890 записан за tove и twin", "tove: сервер использует порт 4999, в реестре 4890", "buzha не записан", "lost: папки", "а запускается"]) expect(drift.problems.join("; ")).toContain(text);
    await writeFile(join(dir, "service-endpoints.json"), "{");
    expect(await registryDrift(dir)).toEqual({ state: "unknown", problems: [] });
    // The Workshop's own lists: folders of applications exist only on the owner's computer, the rest must agree anywhere.
    const own = await registryDrift(repoRoot);
    expect(own.problems.filter(text => !/папки .* нет$/.test(text) && !text.includes("а запускается"))).toEqual([]);
  });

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
