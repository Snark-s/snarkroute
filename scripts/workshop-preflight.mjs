#!/usr/bin/env node
/**
 * SnarkRoute Workshop preflight, read-only.
 * Run via existing SnarkBridge process_start:
 *   node scripts/workshop-preflight.mjs "the user's actual request"
 * Does not create a new capability registry, submit tasks or authorize spending.
 * Fallback for filesystem/command-only access; MCP clients should prefer the
 * workshop_preflight tool (apps/server/src/mcp/agent-ops-tools.ts), which also
 * scores agent notes and a real route preview, not just docs/ and the catalog.
 */
import { readFile, readdir } from "node:fs/promises";
import { resolve, join } from "node:path";

const query = process.argv.slice(2).join(" ").trim();
if (query.length < 2 || query.length > 2000) {
  console.error(JSON.stringify({ status: "PREFLIGHT_UNAVAILABLE", error: "A task query of 2-2000 characters is required." }));
  process.exitCode = 2;
} else {
  const root = resolve(import.meta.dirname, "..");
  const words = [...new Set((query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(w => !["через", "который", "сделать", "нужно", "using", "with", "from", "that", "this"].includes(w)))];
  const score = value => words.reduce((n, w) => n + Number(String(value).toLowerCase().includes(w)), 0);
  const required = ["docs/WORKSHOP-PASSPORT.md", "docs/decisions/REGISTRY.md"];
  try {
    const response = await fetch("http://127.0.0.1:4317/api/agent-ops/catalog", { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error("Workshop capability catalog HTTP " + response.status);
    const body = await response.json();
    if (body.ok !== true || !Array.isArray(body.entries)) throw new Error("Capability catalog returned an invalid response");
    const documents = [];
    for (const file of required) {
      const contents = await readFile(join(root, file), "utf8");
      if (!contents) throw new Error("Empty mandatory Workshop document: " + file);
      documents.push({ path: file, exists: true, versionLine: contents.split(/\r?\n/).find(line => /версия паспорта|version/i.test(line))?.slice(0, 200) ?? null });
    }
    // The wider MCP knowledge tool also has agent notes. This CLI reads docs only.
    const docs = await readdir(join(root, "docs"), { withFileTypes: true });
    const relevantDocs = [];
    for (const item of docs) {
      if (!item.isFile() || !item.name.endsWith(".md")) continue;
      const file = "docs/" + item.name;
      const text = await readFile(join(root, file), "utf8");
      const pts = score(item.name) * 3 + score(text.slice(0, 60_000));
      if (pts > 0) relevantDocs.push({ path: file, score: pts });
    }
    const matches = body.entries.map(entry => ({
      id: entry.id, kind: entry.kind, title: entry.title, summary: entry.summary,
      status: entry.status?.available ? "available" : "not_verified_available",
      checkedAt: entry.status?.checkedAt ?? null, invoke: entry.invoke,
      score: score([entry.id, entry.title, entry.summary].join(" "))
    })).sort((a, b) => b.score - a.score || Number(b.status === "available") - Number(a.status === "available"));
    console.log(JSON.stringify({
      status: "PREFLIGHT_OK", checkedAt: new Date().toISOString(), query,
      origin: "SnarkRoute live /api/agent-ops/catalog + repository docs (not the MCP agent-notes store)",
      catalogCount: body.entries.length, matchedCount: matches.filter(m => m.score > 0).length,
      capabilities: matches.filter(m => m.score > 0).slice(0, 15),
      fallbackCapabilities: matches.filter(m => m.score === 0).slice(0, 5),
      mandatoryDocuments: documents,
      relevantDocuments: relevantDocs.sort((a, b) => b.score - a.score).slice(0, 10),
      nextTools: ["workshop_preflight MCP tool for notes + route preview", "agent_capability_detail", "agent_route_preview", "agent_delegate_submit"],
      warning: "Discovery is not execution. No cost permissions or delegation granted."
    }, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ status: "PREFLIGHT_UNAVAILABLE", query, error: String(error?.message ?? error), next: "Check SnarkRoute service and existing SnarkBridge connection; do not invent capabilities." }));
    process.exitCode = 1;
  }
}
