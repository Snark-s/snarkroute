import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./workshop-preflight.mjs", import.meta.url));

function run(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout, stderr }));
  });
}

async function catalogServer() {
  const server = createServer((request, response) => {
    assert.equal(request.url, "/api/agent-ops/catalog");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      ok: true,
      entries: [{
        id: "service:snarkbridge",
        kind: "service",
        title: "SnarkBridge",
        summary: "Workshop bridge",
        status: { available: true },
        invoke: { kind: "mcp" }
      }]
    }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/api/agent-ops/catalog`,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  };
}

test("reports live capability discovery only after all mandatory sources are readable", async t => {
  const server = await catalogServer();
  t.after(server.close);
  const result = await run(["SnarkBridge workshop"], { SNARKROUTE_PREFLIGHT_CATALOG_URL: server.url });
  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.status, "PREFLIGHT_OK");
  assert.equal(output.catalogCount, 1);
  assert.equal(output.capabilities[0].id, "service:snarkbridge");
  assert.deepEqual(output.mandatoryDocuments, ["docs/WORKSHOP-PASSPORT.md", "docs/decisions/REGISTRY.md"]);
});

test("fails closed when the capability catalog is unavailable", async () => {
  const result = await run(["autonomous workshop task"], {
    SNARKROUTE_PREFLIGHT_CATALOG_URL: "http://127.0.0.1:1/api/agent-ops/catalog"
  });
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stderr).status, "PREFLIGHT_UNAVAILABLE");
  assert.equal(result.stdout, "");
});

test("rejects an empty task before attempting discovery", async () => {
  const result = await run([], {
    SNARKROUTE_PREFLIGHT_CATALOG_URL: "not a URL"
  });
  assert.equal(result.code, 2);
  assert.equal(JSON.parse(result.stderr).status, "PREFLIGHT_UNAVAILABLE");
  assert.match(result.stderr, /2-2000 characters/);
});
