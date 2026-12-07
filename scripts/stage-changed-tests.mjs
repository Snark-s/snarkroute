#!/usr/bin/env node
// Runs the server tests related to what this branch changed since it left main: the Acceptor's machine check for a
// goal step (19.11.2026: with tsc as the only check, strong reviewers refused ten steps in a row — a compile proves
// nothing about the step). The merge base, not main itself: a branch that fell behind would otherwise "change"
// everything main gained since and run a hundred unrelated tests.
import { execFileSync, spawnSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const base = git("merge-base", "HEAD", "main");
const changed = git("diff", "--name-only", base).split(/\r?\n/).filter(Boolean);
console.log(`Ветка отошла от main в ${base.slice(0, 10)}; изменено файлов: ${changed.length}.`);
const server = changed.filter(file => file.startsWith("apps/server/"));
if (!server.length) {
  console.log("Код сервера не менялся: связанных тестов сервера нет.");
  process.exit(0);
}
console.log(`Файлы сервера: ${server.slice(0, 20).join(", ")}${server.length > 20 ? " …" : ""}`);
// Unit tests next to the code (src/) only: the integration tests in test/ probe live local services and fail on a
// clean main whenever a runtime is down, which would refuse a good step for the state of the computer.
const run = spawnSync("pnpm", ["--filter", "@snarkroute/server", "exec", "vitest", "run", "src/", "--changed", base, "--passWithNoTests"],
  { stdio: "inherit", shell: process.platform === "win32",
    env: { ...process.env, JABBERWOCK_MEMORY_PATH: ":memory:" } });
process.exit(run.status ?? 1);
