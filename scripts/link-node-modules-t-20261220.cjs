#!/usr/bin/env node
// Task t-20261220-69b533fb: link this worktree's node_modules to the main checkout so vitest can run offline
// (pnpm install is not available in this session). Creates junctions only inside the worktree; removes nothing.
const fs = require("node:fs");
const path = require("node:path");

const worktree = path.join(__dirname, "..");
const main = "Y:/Процесс/SnarkRoute";
const groups = ["apps", "packages", "packages/adapters", "integrations", "workers"];
const targets = ["", ...groups.flatMap(group => {
  const dir = path.join(main, group);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => `${group}/${entry.name}`);
})];

for (const relative of targets) {
  const link = path.join(worktree, relative, "node_modules");
  const target = path.join(main, relative, "node_modules");
  if (!fs.existsSync(target)) { console.log("skip (no target)", relative || "."); continue; }
  if (fs.existsSync(link)) { console.log("exists", relative || "."); continue; }
  try { fs.symlinkSync(target, link, "junction"); console.log("linked", relative || "."); }
  catch (error) { console.log("failed", relative || ".", error.message); }
}
