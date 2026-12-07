#!/usr/bin/env node
/**
 * Read-only Workshop preflight fallback for MCP clients using SnarkBridge.
 * It reads the live SnarkRoute capability catalog and the two binding Workshop
 * documents. It never submits a task or authorizes spending.
 */
import { readFile, readdir } from "node:fs/promises";
import { resolve, join } from "node:path";

const query = process.argv.slice(2).join(" ").trim();
const catalogUrl = process.env.SNARKROUTE_PREFLIGHT_CATALOG_URL
  ?? "http://127.0.0.1:4317/api/agent-ops/catalog";
if (query.length < 2 || query.length > 2000) {
  console.error(JSON.stringify({ status: "PREFLIGHT_UNAVAILABLE", error: "A task query of 2-2000 characters is required." }));
  process.exitCode = 2;
} else {
  const root = resolve(import.meta.dirname, "..");
  const words = [...new Set((query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
    .filter(word => !["через", "который", "сделать", "нужно", "using", "with", "from", "that", "this"].includes(word)))];
  const score = value => words.reduce((total, word) => total + Number(String(value).toLowerCase().includes(word)), 0);
  const required = ["docs/WORKSHOP-PASSPORT.md", "docs/decisions/REGISTRY.md"];

  try {
    const response = await fetch(catalogUrl, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Workshop capability catalog HTTP ${response.status}`);
    const body = await response.json();
    if (body.ok !== true || !Array.isArray(body.entries)) throw new Error("Capability catalog returned an invalid response");

    const documents = [];
    for (const file of required) {
      const contents = await readFile(join(root, file), "utf8");
      if (!contents) throw new Error(`Empty mandatory Workshop document: ${file}`);
      documents.push({ path: file, exists: true });
    }

    const relevantDocuments = [];
    for (const item of await readdir(join(root, "docs"), { withFileTypes: true })) {
      if (!item.isFile() || !item.name.endsWith(".md")) continue;
      const path = `docs/${item.name}`;
      const text = await readFile(join(root, path), "utf8");
      const points = score(item.name) * 3 + score(text.slice(0, 60_000));
      if (points > 0) relevantDocuments.push({ path, score: points });
    }

    const capabilities = body.entries.map(entry => ({
      id: entry.id,
      kind: entry.kind,
      title: entry.title,
      summary: entry.summary,
      status: entry.status?.available ? "available" : "not_verified_available",
      checkedAt: entry.status?.checkedAt ?? null,
      invoke: entry.invoke,
      score: score([entry.id, entry.title, entry.summary].join(" "))
    })).sort((a, b) => b.score - a.score || Number(b.status === "available") - Number(a.status === "available"));

    console.log(JSON.stringify({
      status: "PREFLIGHT_OK",
      checkedAt: new Date().toISOString(),
      query,
      origin: "SnarkRoute live /api/agent-ops/catalog + repository Workshop documents",
      catalogCount: body.entries.length,
      capabilities: capabilities.filter(item => item.score > 0).slice(0, 15),
      fallbackCapabilities: capabilities.filter(item => item.score === 0).slice(0, 5),
      mandatoryDocuments: documents,
      relevantDocuments: relevantDocuments.sort((a, b) => b.score - a.score).slice(0, 10),
      nextTools: ["workshop_preflight", "agent_capability_detail", "agent_route_preview", "agent_delegate_submit"],
      warning: "Discovery is not execution. No task, cost permission or delegation was created."
    }, null, 2));
  } catch (error) {
    console.error(JSON.stringify({
      status: "PREFLIGHT_UNAVAILABLE",
      query,
      error: String(error?.message ?? error),
      next: "Check SnarkRoute and the existing SnarkBridge connection; do not invent capabilities or start autonomous execution."
    }));
    process.exitCode = 1;
  }
}
