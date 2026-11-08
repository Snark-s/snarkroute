#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

// Controlled fixtures only: never submits work to the live queue or sends messages.
const root = fileURLToPath(new URL("../", import.meta.url));
const vitest = resolve(root, "node_modules/vitest/vitest.mjs");
const result = spawnSync(process.execPath, [vitest, "run", "--root", "apps/server", "src/agent-ops/foreman.test.ts", "src/agent-ops/foreman-cli.test.ts", "src/agent-ops/foreman-integration.test.ts"], { cwd: root, stdio: "inherit", windowsHide: true });
if (result.error) { console.error(result.error.message); process.exitCode = 1; }
else process.exitCode = result.status ?? 1;
