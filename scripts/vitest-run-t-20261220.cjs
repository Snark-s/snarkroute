#!/usr/bin/env node
// Task t-20261220-69b533fb: run vitest from a package directory (it must be the cwd, otherwise tests are not found).
// Usage: node scripts/vitest-run-t-20261220.cjs apps/studio src/features/tech-radar/TechRadar.test.tsx
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.join(__dirname, "..");
const [pkg, ...args] = process.argv.slice(2);
const cwd = path.join(root, pkg);
const result = spawnSync(process.execPath, [path.join(root, "node_modules", "vitest", "vitest.mjs"), "run", ...args], { cwd, stdio: "inherit" });
process.exit(result.status ?? 1);
