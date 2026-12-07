#!/usr/bin/env node
/** Read-only fallback for MCP clients that can reach SnarkRoute only through SnarkBridge commands. */
import { readFile } from "node:fs/promises";
import { resolve, join } from "node:path";

const query = process.argv.slice(2).join(" ").trim();
const unavailable = (error, code = 1) => {
  console.error(JSON.stringify({
    status: "PREFLIGHT_UNAVAILABLE",
    query,
    error: String(error?.message ?? error),
    next: "Restore the existing SnarkRoute/SnarkBridge connection; do not invent a preflight result or start autonomous execution."
  }));
  process.exitCode = code;
};

if (query.length < 2 || query.length > 2000) {
  unavailable("A task query of 2-2000 characters is required.", 2);
} else {
  const root = resolve(import.meta.dirname, "..");
  const mandatoryDocuments = ["docs/WORKSHOP-PASSPORT.md", "docs/decisions/REGISTRY.md"];
  try {
    const catalogUrl = process.env.SNARKROUTE_PREFLIGHT_CATALOG_URL
      ?? "http://127.0.0.1:4317/api/agent-ops/catalog";
    const response = await fetch(catalogUrl, {
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) throw new Error(`Workshop capability catalog HTTP ${response.status}`);
    const body = await response.json();
    if (body.ok !== true || !Array.isArray(body.entries)) {
      throw new Error("Capability catalog returned an invalid response");
    }
    for (const path of mandatoryDocuments) {
      if (!(await readFile(join(root, path), "utf8")).trim()) {
        throw new Error(`Mandatory Workshop document is empty: ${path}`);
      }
    }
    const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])];
    const score = value => words.reduce((total, word) => total + Number(String(value).toLowerCase().includes(word)), 0);
    const capabilities = body.entries
      .map(entry => ({
        id: entry.id,
        kind: entry.kind,
        title: entry.title,
        status: entry.status?.available ? "available" : "not_verified_available",
        invoke: entry.invoke,
        score: score([entry.id, entry.title, entry.summary].join(" "))
      }))
      .sort((a, b) => b.score - a.score)
      .filter(entry => entry.score > 0)
      .slice(0, 15);
    console.log(JSON.stringify({
      status: "PREFLIGHT_OK",
      checkedAt: new Date().toISOString(),
      query,
      origin: "live SnarkRoute capability catalog plus mandatory Workshop passport and owner decisions",
      catalogCount: body.entries.length,
      capabilities,
      mandatoryDocuments,
      nextTools: ["agent_capability_detail", "agent_route_preview", "agent_delegate_submit"],
      warning: "Discovery is not execution. This fallback submitted no task and granted no spending or external-action permission."
    }, null, 2));
  } catch (error) {
    unavailable(error);
  }
}
