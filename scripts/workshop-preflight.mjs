#!/usr/bin/env node
/** Read-only Workshop preflight fallback for clients with command access but no MCP. */
import { readFile } from "node:fs/promises";
import { resolve, join } from "node:path";

const query = process.argv.slice(2).join(" ").trim();
const catalogUrl = process.env.SNARKROUTE_CATALOG_URL ?? "http://127.0.0.1:4317/api/agent-ops/catalog";
if (query.length < 2 || query.length > 2000) {
  console.error(JSON.stringify({ status: "PREFLIGHT_UNAVAILABLE", error: "A task query of 2-2000 characters is required." }));
  process.exitCode = 2;
} else {
  const root = resolve(import.meta.dirname, "..");
  try {
    const parsedCatalogUrl = new URL(catalogUrl);
    if (parsedCatalogUrl.protocol !== "http:" || !["127.0.0.1", "localhost", "::1"].includes(parsedCatalogUrl.hostname)) {
      throw new Error("Workshop capability catalog URL must use loopback HTTP");
    }
    const response = await fetch(parsedCatalogUrl, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error("Workshop capability catalog HTTP " + response.status);
    const body = await response.json();
    if (body.ok !== true || !Array.isArray(body.entries)) throw new Error("Capability catalog returned an invalid response");
    const mandatoryDocuments = [];
    for (const path of ["docs/WORKSHOP-PASSPORT.md", "docs/decisions/REGISTRY.md"]) {
      const contents = await readFile(join(root, path), "utf8");
      if (!contents) throw new Error("Empty mandatory Workshop document: " + path);
      mandatoryDocuments.push({ path, exists: true });
    }
    console.log(JSON.stringify({
      status: "PREFLIGHT_OK", checkedAt: new Date().toISOString(), query,
      origin: "SnarkRoute live /api/agent-ops/catalog + mandatory repository authorities",
      catalogCount: body.entries.length, capabilities: body.entries, mandatoryDocuments,
      warning: "Discovery is not execution. No cost permissions or delegation granted."
    }, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ status: "PREFLIGHT_UNAVAILABLE", query, error: String(error?.message ?? error), next: "Check SnarkRoute and SnarkBridge; do not invent capabilities or start autonomous execution." }));
    process.exitCode = 1;
  }
}
