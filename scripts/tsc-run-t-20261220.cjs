#!/usr/bin/env node
// Task t-20261220-69b533fb: typecheck a package from its own directory (tsconfig paths are relative to it).
// Usage: node scripts/tsc-run-t-20261220.cjs apps/studio
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.join(__dirname, "..");
const pkg = process.argv[2];
const result = spawnSync(process.execPath, [path.join(root, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json", "--noEmit"], { cwd: path.join(root, pkg), stdio: "inherit" });
console.log(`tsc ${pkg} exit ${result.status}`);
process.exit(result.status ?? 1);
