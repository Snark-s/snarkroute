#!/usr/bin/env node
// Task t-20261220-69b533fb: run a git command in the shared checkout (read-only use first: status before any merge).
const { execFileSync } = require("node:child_process");
try {
  process.stdout.write(execFileSync("git", process.argv.slice(2), { cwd: "Y:/Процесс/SnarkRoute", encoding: "utf8" }) || "(no output)\n");
} catch (error) {
  process.stdout.write(String(error.stdout || "") + String(error.stderr || ""));
  process.exitCode = 1;
}
