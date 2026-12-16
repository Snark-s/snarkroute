import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { publishLauncherBuild, launcherSourceVersion } from "./launcher-frontend.mjs";
import { frontendSources } from "./workshop-source.mjs";

test("compares the published frontend with source using the launcher's port overrides", async () => {
  const root = await mkdtemp(join(tmpdir(), "workshop-source-test-"));
  try {
    for (const path of ["apps/launcher/src", "apps/snarkroute/public", "apps/launcher/dist", "scripts"]) {
      await mkdir(join(root, path), { recursive: true });
    }
    for (const path of ["apps/launcher/index.html", "apps/launcher/package.json", "apps/launcher/vite.config.ts",
      "apps/launcher/tsconfig.json", "tsconfig.base.json", "pnpm-lock.yaml", "scripts/launcher-frontend.mjs"]) {
      await writeFile(join(root, path), "");
    }
    const build = await launcherSourceVersion(root, { VITE_API_BASE_URL: "http://127.0.0.1:4519", VITE_LAUNCHER_CONTROL_PORT: "4518" });
    await writeFile(join(root, "apps/launcher/dist/workshop-version.json"), JSON.stringify({ build }));
    assert.deepEqual(await frontendSources(root, "4519", "4518"), { published: build, current: build });
    await writeFile(join(root, "apps/launcher/src/entry.ts"), "export {};");
    assert.notEqual((await frontendSources(root, "4519", "4518")).current, build);
    assert.deepEqual(await frontendSources(root), {});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("publishes the next launcher document while keeping assets for open launcher tabs", async () => {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, "workshop-frontend-test-"));
  const staging = join(root, "staging");
  const dist = join(root, "dist");
  try {
    await mkdir(join(staging, "assets"), { recursive: true });
    await mkdir(join(dist, "assets"), { recursive: true });
    await writeFile(join(dist, "assets", "old.js"), "old");
    await writeFile(join(staging, "assets", "new.js"), "new");
    await writeFile(join(staging, "index.html"), '<script src="/assets/new.js"></script>');
    await writeFile(join(staging, "workshop-version.json"), '{"build":"new"}');
    await publishLauncherBuild(staging, dist);
    assert.match(await readFile(join(dist, "index.html"), "utf8"), /new\.js/);
    assert.deepEqual(JSON.parse(await readFile(join(dist, "workshop-version.json"), "utf8")), { build: "new" });
    assert.equal(await readFile(join(dist, "assets", "old.js"), "utf8"), "old");
    assert.equal(await readFile(join(dist, "assets", "new.js"), "utf8"), "new");
  } finally {
    if (dirname(root) === parent) await rm(root, { recursive: true, force: true });
  }
});

test("restores the previous index if publishing the version marker fails", async () => {
  const root = await mkdtemp(join(resolve(tmpdir()), "workshop-rollback-test-"));
  const staging = join(root, "staging");
  const dist = join(root, "dist");
  try {
    await mkdir(staging);
    await mkdir(join(dist, "workshop-version.json"), { recursive: true });
    await writeFile(join(dist, "index.html"), "old index");
    await writeFile(join(staging, "index.html"), "new index");
    await writeFile(join(staging, "workshop-version.json"), '{"build":"new"}');
    await assert.rejects(publishLauncherBuild(staging, dist));
    assert.equal(await readFile(join(dist, "index.html"), "utf8"), "old index");
  } finally {
    if (dirname(root) === resolve(tmpdir())) await rm(root, { recursive: true, force: true });
  }
});

test("the running launcher serves separate Workshop and SnarkBrowser tab metadata", {
  skip: !process.env.SNARKROUTE_TEST_LIVE_LAUNCHER,
}, async () => {
  const { chromium } = await import("../apps/server/node_modules/playwright-core/index.mjs");
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  const base = new URL(process.env.SNARKROUTE_TEST_LIVE_LAUNCHER);
  assert.equal(base.hostname, "127.0.0.1");
  try {
    const page = await browser.newPage();
    await page.goto(new URL("/snarkbrowser", base).href);
    await page.waitForFunction(() => document.title === "Браузер ChatGPT");
    const icon = page.locator('link[rel="icon"]');
    assert.equal(await icon.getAttribute("href"), "/snarkbrowser-icon.svg");
    const response = await page.request.get(new URL("/snarkbrowser-icon.svg", base).href);
    assert.match(response.headers()["content-type"], /image\/svg\+xml/);
    assert.match(await response.text(), /viewBox="0 0 32 32"/);
    await page.getByRole("link", { name: "Мастерская" }).click();
    await page.waitForFunction(() => document.title === "Мастерская");
    assert.equal(await icon.getAttribute("href"), "/launcher-icon.png");
  } finally {
    await browser.close();
  }
});
