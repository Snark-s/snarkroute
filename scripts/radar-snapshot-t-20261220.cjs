#!/usr/bin/env node
// Compact read-only snapshot of the live Tech Radar catalog and queue (task t-20261220-69b533fb).
// Reads only; writes a JSON file under reports/. No model, paid or network-external calls.
const fs = require("node:fs");
const path = require("node:path");

const base = process.env.SNARKROUTE_BASE || "http://127.0.0.1:4317";
const token = process.env.SNARKROUTE_AGENT_TOKEN || "";

async function get(url) {
  const response = await fetch(base + url, { headers: token ? { "x-snarkroute-agent-token": token } : {} });
  const text = await response.text();
  try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text.slice(0, 400) }; }
}

(async () => {
  const radar = await get("/api/tech-radar");
  const out = { observedAt: new Date().toISOString(), status: radar.status };
  if (radar.status === 200 && radar.body && typeof radar.body === "object") {
    const state = radar.body;
    out.projectCount = state.projects.length;
    out.projects = state.projects.map(p => ({
      id: p.id,
      name: p.name,
      url: p.canonicalUrl,
      createdAt: p.createdAt,
      researchCount: p.researchCount,
      lastRecommendation: p.research?.at(-1)?.recommendation ?? null,
      decisions: (p.decisions || []).map(d => ({ status: d.status, at: d.at, note: (d.note || "").slice(0, 160) })),
      watch: p.watch,
      mentions: (p.mentions || []).map(m => ({ source: m.source, at: m.at, note: (m.note || "").slice(0, 160) })),
      handoff: p.handoff ? { taskId: p.handoff.taskId, at: p.handoff.at } : undefined,
      testHandoff: p.testHandoff ? { taskId: p.testHandoff.taskId, at: p.testHandoff.at } : undefined,
      reviewArchive: p.reviewArchive,
      priority: p.priority,
      priorityNote: p.priorityNote
    }));
    out.jobs = state.jobs.map(j => ({ id: j.id, projectId: j.projectId, status: j.status, createdAt: j.createdAt, updatedAt: j.updatedAt, waiting: j.waiting, retries: j.retries, error: (j.error || "").slice(0, 200) }));
    out.review = state.review ? { id: state.review.id, status: state.review.status, createdAt: state.review.createdAt, waiting: state.review.waiting, entryCount: state.review.entries?.length ?? 0 } : null;
    out.capabilityCount = (state.capabilities || []).length;
    out.inventoryCount = (state.inventory || []).length;
  } else {
    out.error = radar.body;
  }
  const file = path.join(__dirname, "..", "reports", process.argv[2] || "radar-snapshot-t-20261220-69b533fb.json");
  fs.writeFileSync(file, JSON.stringify(out, null, 1), "utf8");
  console.log("saved", file, "status", out.status, "projects", out.projectCount, "jobs", out.jobs ? out.jobs.length : 0);
  if (out.jobs) {
    const byStatus = {};
    for (const job of out.jobs) byStatus[job.status] = (byStatus[job.status] || 0) + 1;
    console.log("jobs by status", JSON.stringify(byStatus));
  }
})();
