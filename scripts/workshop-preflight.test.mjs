import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./workshop-preflight.mjs", import.meta.url));

test("workshop preflight fails closed before discovery for an invalid task", () => {
  const result = spawnSync(process.execPath, [script, "x"], {
    encoding: "utf8",
    windowsHide: true,
  });

  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.deepEqual(JSON.parse(result.stderr), {
    status: "PREFLIGHT_UNAVAILABLE",
    error: "A task query of 2-2000 characters is required.",
  });
});

test("workshop preflight reports PREFLIGHT_UNAVAILABLE when SnarkRoute is unreachable", () => {
  const result = spawnSync(process.execPath, [script, "Find existing Workshop capabilities"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, SNARKROUTE_CATALOG_URL: "http://127.0.0.1:1/api/agent-ops/catalog" },
  });

  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const response = JSON.parse(result.stderr);
  assert.equal(response.status, "PREFLIGHT_UNAVAILABLE");
  assert.equal(response.query, "Find existing Workshop capabilities");
  assert.match(response.next, /do not invent capabilities or start autonomous execution/);
});

test("workshop preflight refuses a non-loopback catalog", () => {
  const result = spawnSync(process.execPath, [script, "Find existing Workshop capabilities"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, SNARKROUTE_CATALOG_URL: "https://example.com/api/agent-ops/catalog" },
  });

  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(JSON.parse(result.stderr).error, /must use loopback HTTP/);
});
