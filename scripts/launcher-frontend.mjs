import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

async function filesIn(root) {
  const files = await readdir(root, { recursive: true, withFileTypes: true });
  return files.filter(item => item.isFile()).map(item => join(item.parentPath, item.name)).sort();
}

export async function launcherSourceVersion(root, env) {
  const app = join(root, "apps", "launcher");
  const files = [
    "apps/launcher/index.html", "apps/launcher/package.json", "apps/launcher/vite.config.ts",
    "apps/launcher/tsconfig.json", "tsconfig.base.json", "pnpm-lock.yaml", "scripts/launcher-frontend.mjs",
  ].map(path => join(root, path));
  files.push(...await filesIn(join(app, "src")), ...await filesIn(join(root, "apps", "snarkroute", "public")));
  const hash = createHash("sha256");
  for (const file of files) hash.update(relative(root, file).replaceAll("\\", "/")).update("\0").update(await readFile(file)).update("\0");
  for (const name of ["VITE_API_BASE_URL", "VITE_LAUNCHER_CONTROL_PORT"]) hash.update(name + "=" + (env[name] ?? "") + "\0");
  return hash.digest("hex");
}

async function writeAtomically(destination, write) {
  const temp = destination + "." + randomUUID() + ".tmp";
  await mkdir(dirname(destination), { recursive: true });
  try { await write(temp); await rename(temp, destination); }
  finally { await rm(temp, { force: true }); }
}

function copyAtomically(source, destination) {
  return writeAtomically(destination, temp => copyFile(source, temp));
}

export async function publishLauncherBuild(staging, destination) {
  const entryName = "index.html";
  const versionName = "workshop-version.json";
  const entry = join(destination, entryName);
  const version = join(destination, versionName);
  const nextIndex = await readFile(join(staging, entryName));
  const nextVersion = await readFile(join(staging, versionName));
  if (typeof JSON.parse(nextVersion.toString("utf8")).build !== "string") {
    throw new Error("Сборка лаунчера не содержит версии.");
  }
  await mkdir(destination, { recursive: true });
  const lock = join(destination, ".publish-lock");
  await mkdir(lock);
  try {
    const previousIndex = await readFile(entry).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    for (const file of await filesIn(staging)) {
      const path = relative(staging, file);
      if (path === entryName || path === versionName) continue;
      await copyAtomically(file, join(destination, path));
    }
    // Open tabs can continue to load the hashed assets of the previous version.
    await writeAtomically(entry, temp => writeFile(temp, nextIndex));
    try {
      await writeAtomically(version, temp => writeFile(temp, nextVersion));
    } catch (commitError) {
      try {
        if (previousIndex) await writeAtomically(entry, temp => writeFile(temp, previousIndex));
        else await rm(entry, { force: true });
      } catch (rollbackError) {
        throw new AggregateError([commitError, rollbackError], "Не удалось опубликовать сборку и восстановить предыдущий index.html.");
      }
      throw commitError;
    }
  } finally {
    await rmdir(lock);
  }
}

function runNode(cwd, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: "inherit", windowsHide: true });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error(`Не удалось собрать интерфейс Мастерской (код ${code}).`)));
  });
}

export async function refreshLauncherFrontend(root, env) {
  const app = resolve(root, "apps", "launcher");
  const destination = join(app, "dist");
  const version = await launcherSourceVersion(root, env);
  const current = await readFile(join(destination, "workshop-version.json"), "utf8")
    .then(value => JSON.parse(value), () => undefined).catch(() => undefined);
  if (current?.build === version) {
    const html = await readFile(join(destination, "index.html"), "utf8").catch(() => "");
    const entry = html.match(/<script[^>]+src="\/([^"]+)"/)?.[1];
    if (entry && await readFile(join(destination, entry)).then(() => true, () => false)) return { build: version, updated: false };
  }
  const staging = await mkdtemp(join(app, ".workshop-build-"));
  try {
    const buildEnv = { ...process.env, ...env, VITE_WORKSHOP_FRONTEND_BUILD: version };
    await runNode(app, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"], buildEnv);
    await runNode(app, ["node_modules/vite/bin/vite.js", "build", "--outDir", staging], buildEnv);
    if (await launcherSourceVersion(root, env) !== version) throw new Error("Исходники Мастерской изменились во время сборки. Запустите обновление ещё раз.");
    await publishLauncherBuild(staging, destination);
    return { build: version, updated: true };
  } finally {
    if (dirname(staging) === app && relative(app, staging).startsWith(".workshop-build-")) {
      await rm(staging, { recursive: true, force: true });
    }
  }
}
