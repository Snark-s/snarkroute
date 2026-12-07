import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../apps/server/src/mcp/agent-ops-tools.ts", import.meta.url), "utf8");

test("workshop_preflight is a fail-closed MCP adapter over existing Workshop services", () => {
  assert.match(source, /registerTool\("workshop_preflight"/);
  assert.match(source, /ops\.catalog\.list/);
  assert.match(source, /ops\.knowledge\.search/);
  assert.match(source, /readPassportVersion\(\)/);
  assert.match(source, /ops\.tasks\.previewRoute/);
  assert.match(source, /if \(mode === "preview"\).*submitted: false/s);
  assert.match(source, /ops\.tasks\.submit\(identity, spec\)/);
  assert.match(source, /status: "PREFLIGHT_UNAVAILABLE", submitted: false/);
});
