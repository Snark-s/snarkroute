import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { frontendSources, serverLaunchSource } from "../../../../scripts/workshop-source.mjs";

export function launchSource() {
  try {
    const source = JSON.parse(process.env.SNARKROUTE_LAUNCH_SOURCE ?? "");
    if (typeof source.revision === "string" && /^[a-f0-9]{40}$/.test(source.revision) &&
        typeof source.sourceHash === "string" && /^[a-f0-9]{64}$/.test(source.sourceHash) && typeof source.dirty === "boolean") {
      return { revision: source.revision, dirty: source.dirty, sourceHash: source.sourceHash };
    }
  } catch { /* process was launched without a source stamp */ }
  return undefined;
}

export function compareSources(started?: string, current?: string) {
  const valid = (value?: string) => !!value && /^[a-f0-9]{64}$/.test(value);
  if (!valid(started) || !valid(current)) return "unknown" as const;
  return started === current ? "ok" as const : "warning" as const;
}

type Manifest = { name?: string; main?: string; dependencies?: Record<string, string> };
const WORKSPACE_FOLDERS = ["packages", "packages/adapters"];

async function manifest(path: string): Promise<Manifest> {
  return JSON.parse(await readFile(path, "utf8")) as Manifest;
}

/** Newest modification time below a folder, skipping tests. Missing folder gives undefined. */
async function newest(folder: string, skipTests: boolean): Promise<number | undefined> {
  let entries;
  try { entries = await readdir(folder, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  let latest: number | undefined;
  for (const entry of entries) {
    const path = join(folder, entry.name);
    const time = entry.isDirectory() ? await newest(path, skipTests)
      : entry.isFile() && !(skipTests && /\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) ? (await stat(path)).mtimeMs : undefined;
    if (time !== undefined && (latest === undefined || time > latest)) latest = time;
  }
  return latest;
}

/**
 * The server fingerprint hashes packages' sources, but the server executes their dist/ output.
 * A source edit newer than every built file means no build ran since: the running adapter may be stale.
 * Read-only. It never rebuilds or restarts anything.
 */
export async function packageBuilds(root: string) {
  try {
    const byName = new Map<string, { folder: string; info: Manifest }>();
    for (const parent of WORKSPACE_FOLDERS) {
      const entries = await readdir(join(root, parent), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const folder = join(root, parent, entry.name);
        const info = await manifest(join(folder, "package.json")).catch(() => undefined);
        if (info?.name) byName.set(info.name, { folder, info });
      }
    }
    const pending = Object.entries((await manifest(join(root, "apps/server/package.json"))).dependencies ?? {})
      .filter(([, spec]) => spec.startsWith("workspace:")).map(([name]) => name);
    const seen = new Set<string>();
    const stale: string[] = [];
    while (pending.length) {
      const name = pending.pop()!;
      if (seen.has(name)) continue;
      seen.add(name);
      const item = byName.get(name);
      if (!item) return { state: "unknown" as const };
      pending.push(...Object.entries(item.info.dependencies ?? {}).filter(([, spec]) => spec.startsWith("workspace:")).map(([dep]) => dep));
      const main = item.info.main?.replace(/^\.\//, "");
      // Packages loaded from their sources need no build.
      if (!main || !main.startsWith("dist/")) continue;
      const [source, built] = await Promise.all([newest(join(item.folder, "src"), true), newest(join(item.folder, dirname(main)), false)]);
      if (source === undefined) continue;
      if (built === undefined || source > built) stale.push(name.replace(/^@snarkroute\//, ""));
    }
    return { state: stale.length ? "warning" as const : "ok" as const, stale: stale.sort(), checked: seen.size };
  } catch {
    return { state: "unknown" as const };
  }
}

const branchOf = (root: string) => new Promise<string | undefined>(done => execFile("git", ["--no-optional-locks", "branch", "--show-current"], { cwd: root, windowsHide: true, timeout: 5000 },
  (error, stdout) => done(error ? undefined : String(stdout).trim() || "без ветки")));

type Compared = ReturnType<typeof compareSources>;
export async function versionDiagnostics(root: string): Promise<{
  server: { state: Compared; dirty?: boolean; revision?: string; branch?: string }; frontend: { state: Compared; build?: string; publishedAt?: string };
  packages: { state: Compared; stale?: string[]; checked?: number };
}> {
  const [source, ui, packages, branch, published] = await Promise.all([
    serverLaunchSource(root),
    frontendSources(root, process.env.API_PORT, process.env.SNARKROUTE_LAUNCHER_CONTROL_PORT),
    packageBuilds(root), branchOf(root),
    stat(join(root, "apps/launcher/dist/workshop-version.json")).then(info => info.mtime.toISOString(), () => undefined),
  ]);
  return {
    server: { state: compareSources(launchSource()?.sourceHash, source?.sourceHash), dirty: source?.dirty,
      revision: source?.revision.slice(0, 12), branch },
    frontend: { state: compareSources(ui.published, ui.current), build: ui.published, publishedAt: published },
    packages,
  };
}
