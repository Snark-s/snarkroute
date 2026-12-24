#!/usr/bin/env node
// Task t-20261220-69b533fb: render the real Tech Radar queue block with live catalog data and print it as text.
// Reads only (GET /api/tech-radar), renders the actual QueuePanel from apps/studio through Vite SSR. No writes, no models.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire, register } from "node:module";
import { pathToFileURL } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const studio = path.join(root, "apps", "studio");
const require_ = createRequire(path.join(studio, "package.json"));
// Vite lives in the studio package, not in the repo root: resolve it from there.
const viteEntry = path.join(path.dirname(require_.resolve("vite")), "dist", "node", "index.js");
const { createServer } = await import(pathToFileURL(viteEntry).href);
const base = process.env.SNARKROUTE_BASE || "http://127.0.0.1:4317";
const token = process.env.SNARKROUTE_AGENT_TOKEN || "";

const response = await fetch(`${base}/api/tech-radar`, { headers: token ? { "x-snarkroute-agent-token": token } : {} });
console.log(`GET /api/tech-radar → ${response.status}`);
const catalog = await response.json();

const vite = await createServer({ root: studio, appType: "custom", server: { middlewareMode: true }, logLevel: "warn" });
try {
  const mod = await vite.ssrLoadModule("/src/features/tech-radar/TechRadar.tsx");
  const { createElement } = require_("react");
  const { renderToStaticMarkup } = require_("react-dom/server");
  const markup = renderToStaticMarkup(createElement(mod.QueuePanel, { catalog, onSelect: () => undefined }));
  const text = markup
    .replace(/<button /g, "\n<button ")
    .replace(/<\/strong>|<\/span>|<\/small>/g, " · ")
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/&laquo;/g, "«").replace(/&raquo;/g, "»")
    .split("\n").map(line => line.replace(/\s+/g, " ").replace(/ · $/, "").trim()).filter(Boolean);
  console.log(`rendered QueuePanel, markup ${markup.length} chars, lines ${text.length}`);
  for (const [index, line] of text.entries()) console.log(`${String(index).padStart(2, " ")}| ${line}`);
} finally {
  await vite.close();
}
