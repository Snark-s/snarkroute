#!/usr/bin/env node
// Thin git wrapper for task t-20261220-69b533fb: runs git in this worktree with explicit arguments.
const { execFileSync } = require("node:child_process");
const cwd = require("node:path").join(__dirname, "..");
try {
  process.stdout.write(execFileSync("git", process.argv.slice(2), { cwd, encoding: "utf8" }) || "(no output)\n");
} catch (error) {
  process.stdout.write(String(error.stdout || "") + String(error.stderr || ""));
  process.exitCode = 1;
}
