#!/usr/bin/env node
// Prepares a goal step's worktree for the Acceptor's checks: dependencies from the local pnpm store (no network) and
// the workspace packages the server imports from dist. 20.11.2026: OpenCode finished a step, but `pnpm exec tsc`
// failed with «Command "tsc" not found» — earlier steps had passed only because Codex and Claude ran `pnpm install`
// in the worktree themselves. The checks no longer depend on what the executor happened to do.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const run = (args, why) => {
  console.log(`${why}: pnpm ${args.join(" ")}`);
  const result = spawnSync("pnpm", args, { stdio: "inherit", shell: process.platform === "win32",
    env: { ...process.env, NODE_ENV: "development" } });
  if (result.status !== 0) process.exit(result.status ?? 1);
};

// Always: the root store can be there while the workspace packages have no node_modules of their own (22.11.2026:
// «Зависимости на месте», then «tsc not found» in packages/protocol). On a complete install this takes seconds.
run(["install", "--offline", "--prod=false"], "Зависимости");
if (!existsSync("packages/model-catalog/dist")) run(["--filter", "@snarkroute/server^...", "build"], "Пакеты рабочей области не собраны");
else console.log("Пакеты рабочей области собраны.");
