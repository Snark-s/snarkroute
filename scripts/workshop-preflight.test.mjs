import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

const scripts = dirname(fileURLToPath(import.meta.url));

test("workshop preflight fails closed before network access when the query is absent", () => {
  const result = spawnSync(process.execPath, [join(scripts, "workshop-preflight.mjs")], { encoding: "utf8" });
  assert.equal(result.status, 2);
  const body = JSON.parse(result.stderr);
  assert.equal(body.status, "PREFLIGHT_UNAVAILABLE");
  assert.match(body.error, /2-2000/);
  assert.equal(result.stdout, "");
});

test("workshop preflight reports PREFLIGHT_UNAVAILABLE when the live catalog cannot be reached", () => {
  const result = spawnSync(process.execPath, [join(scripts, "workshop-preflight.mjs"), "find workshop capability"], {
    encoding: "utf8",
    env: {
      ...process.env,
      SNARKROUTE_PREFLIGHT_CATALOG_URL: "http://127.0.0.1:1/api/agent-ops/catalog"
    }
  });

  assert.equal(result.status, 1);
  const body = JSON.parse(result.stderr);
  assert.equal(body.status, "PREFLIGHT_UNAVAILABLE");
  assert.match(body.next, /do not invent capabilities or start autonomous execution/i);
  assert.equal(result.stdout, "");
});

test("the штатный MCP workshop_preflight is registered fail-closed on existing Workshop services", () => {
  const source = readFileSync(resolve(scripts, "../apps/server/src/mcp/agent-ops-tools.ts"), "utf8");
  const registration = source.slice(source.indexOf('server.registerTool("workshop_preflight"'), source.indexOf('server.registerTool("agent_capability_detail"'));
  assert.match(registration, /ops\.catalog\.list/);
  assert.match(registration, /ops\.knowledge\.search/);
  assert.match(registration, /previewRoute/);
  assert.match(registration, /PREFLIGHT_UNAVAILABLE/);
  assert.match(registration, /No task, delegation or spending permission was created/);
});
