import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { launcherSourceVersion } from "./launcher-frontend.mjs";

const gitAsync = promisify(execFile);
const runtimeInputs = [
  "apps/server/src", "apps/server/package.json", "packages", "pnpm-lock.yaml", "service-endpoints.json",
  "config/yue2.local.json", "scripts/foreman-registry.mjs", "scripts/workshop-source.mjs", "scripts/launcher-frontend.mjs",
];

export async function serverLaunchSource(root) {
  const git = (...args) => gitAsync("git", ["--no-optional-locks", ...args], {
    cwd: root, windowsHide: true, timeout: 6000, maxBuffer: 4 * 1024 * 1024,
  }).then(result => result.stdout);
  try {
    const [revision, status, files] = await Promise.all([
      git("rev-parse", "HEAD"),
      git("status", "--porcelain", "--untracked-files=all", "--", ...runtimeInputs),
      git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...runtimeInputs),
    ]);
    const sources = files.split("\0").filter(path => path && (path.includes("/src/") || path.endsWith("/package.json") || !path.startsWith("packages/")));
    const hash = createHash("sha256");
    for (const path of [...new Set(sources)].sort()) {
      hash.update(path + "\0");
      try { hash.update(await readFile(join(root, path))); }
      catch (error) { if (error.code !== "ENOENT") throw error; hash.update("absent"); }
      hash.update("\0");
    }
    return { revision: revision.trim(), dirty: Boolean(status), sourceHash: hash.digest("hex") };
  } catch {
    return undefined;
  }
}

/** Read the same inputs and overrides as start-launcher. A manual build has no comparable stamp. */
export async function frontendSources(root, apiPort, controlPort) {
  if (!apiPort || !controlPort) return {};
  const [current, published] = await Promise.all([
    launcherSourceVersion(root, { VITE_API_BASE_URL: "http://127.0.0.1:" + apiPort, VITE_LAUNCHER_CONTROL_PORT: controlPort })
      .catch(() => undefined),
    readFile(join(root, "apps/launcher/dist/workshop-version.json"), "utf8")
      .then(text => JSON.parse(text).build).catch(() => undefined),
  ]);
  return { current, published: typeof published === "string" ? published : undefined };
}
