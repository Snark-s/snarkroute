#!/usr/bin/env node
// Task t-20261220-69b533fb: print the live Tech Radar evidence to stdout so it can be checked without opening report files.
// Read-only: GET /api/tech-radar, /health, /analysis-model, /telegram. Compares the owner's decisions with the snapshot
// taken before the task started (reports/radar-snapshot-before-t-20261220-69b533fb.json). No writes, no model or paid calls.
const fs = require("node:fs");
const path = require("node:path");

const base = process.env.SNARKROUTE_BASE || "http://127.0.0.1:4317";
const token = process.env.SNARKROUTE_AGENT_TOKEN || "";
const headers = token ? { "x-snarkroute-agent-token": token } : {};
const cut = (value, n = 200) => (value == null ? "—" : String(value).replace(/\s+/g, " ").slice(0, n));

async function get(url) {
  const response = await fetch(base + url, { headers });
  const text = await response.text();
  let body; try { body = JSON.parse(text); } catch { body = text.slice(0, 300); }
  return { status: response.status, body };
}

(async () => {
  const radar = await get("/api/tech-radar");
  const health = await get("/api/tech-radar/health");
  const model = await get("/api/tech-radar/analysis-model");
  const telegram = await get("/api/tech-radar/telegram");
  console.log(`live reads: /api/tech-radar ${radar.status} · /health ${health.status} · /analysis-model ${model.status} · /telegram ${telegram.status}`);
  if (radar.status !== 200) { console.log("catalog unavailable:", cut(JSON.stringify(radar.body))); process.exit(1); }
  const state = radar.body;
  const byStatus = {};
  for (const job of state.jobs) byStatus[job.status] = (byStatus[job.status] || 0) + 1;
  console.log(`catalog: projects ${state.projects.length}, jobs ${state.jobs.length} ${JSON.stringify(byStatus)}, capabilities ${(state.capabilities || []).length}, inventory ${(state.inventory || []).length}`);

  console.log("\n== 1. Решения владельца (живое чтение) ==");
  const live = [];
  for (const project of state.projects) for (const decision of project.decisions || []) live.push({ project: project.name, projectId: project.id, status: decision.status, at: decision.at, note: cut(decision.note, 120) });
  live.sort((a, b) => a.at.localeCompare(b.at));
  console.log(`всего решений: ${live.length}`);
  for (const item of live) console.log(` · ${item.at} ${item.project} → ${item.status} · ${item.note}`);

  const baselineFile = path.join(__dirname, "..", "reports", "radar-snapshot-before-t-20261220-69b533fb.json");
  const baseline = JSON.parse(fs.readFileSync(baselineFile, "utf8"));
  const key = item => `${item.projectId}|${item.status}|${item.at}`;
  const before = [];
  for (const project of baseline.projects) for (const decision of project.decisions || []) before.push({ project: project.name, projectId: project.id, status: decision.status, at: decision.at });
  const liveKeys = new Set(live.map(key));
  const beforeKeys = new Set(before.map(key));
  const lost = before.filter(item => !liveKeys.has(key(item)));
  const added = live.filter(item => !beforeKeys.has(key(item)));
  console.log(`сверка с состоянием до задачи (${baseline.observedAt}): было ${before.length}, стало ${live.length}, исчезло ${lost.length}, добавилось ${added.length}`);
  for (const item of lost) console.log(`   ИСЧЕЗЛО: ${key(item)} (${item.project})`);
  for (const item of added) console.log(`   ДОБАВИЛОСЬ: ${key(item)} (${item.project})`);
  const lostProjects = baseline.projects.filter(p => !state.projects.some(live => live.id === p.id));
  console.log(`проектов было ${baseline.projects.length}, стало ${state.projects.length}, удалённых ${lostProjects.length}${lostProjects.length ? ": " + lostProjects.map(p => p.name).join(", ") : ""}`);

  console.log("\n== 2. Настройки владельца (живое чтение) ==");
  const choice = model.body?.choice;
  console.log(`модель анализа: ${choice ? `${choice.provider} / ${choice.model}${choice.effort ? ` · ${choice.effort}` : ""} · записано ${choice.at ?? choice.updatedAt}` : "не выбрана (автоматический порядок)"}`);
  for (const source of telegram.body?.sources || []) console.log(` · источник ${source.id} · ${source.enabled ? "включён" : "выключен"} · раз в ${source.intervalMinutes} мин · ошибка: ${cut(source.lastError, 80)}`);

  console.log("\n== 3. Находки Белого Кролика по Carbon Orchestrator / Astra (живое чтение /health) ==");
  const findings = health.body?.rabbit?.findings || [];
  console.log(`всего находок в службе: ${findings.length}, ждут разбора: ${health.body?.rabbit?.pending ?? "—"}, последний прогон: ${health.body?.rabbit?.lastAt ?? "—"}`);
  const matched = findings.filter(item => /carbon|astra|antigravity/i.test(`${item.name} ${item.url} ${item.why} ${item.source_url}`));
  console.log(`совпадений по carbon|astra|antigravity: ${matched.length}`);
  const seen = new Map();
  for (const item of matched) {
    const dupKey = `${item.url}|${cut(item.why, 60)}`;
    seen.set(dupKey, (seen.get(dupKey) || 0) + 1);
    console.log(` · ${item.at} · ${item.name} · вердикт ${item.verdict} · исследовано: ${item.researched}`);
    console.log(`   ссылка: ${item.url}`);
    console.log(`   источник: ${item.source_url}`);
    console.log(`   почему: ${cut(item.why, 400)}`);
  }
  const duplicates = [...seen.entries()].filter(([, count]) => count > 1);
  console.log(`дублей (одинаковая ссылка и обоснование): ${duplicates.length}${duplicates.length ? ": " + duplicates.map(([k, c]) => `${k} ×${c}`).join("; ") : ""}`);
  const carbonProject = state.projects.filter(p => /carbon|antigravity/i.test(`${p.name} ${p.canonicalUrl}`));
  console.log(`проектов каталога с таким именем: ${carbonProject.length}${carbonProject.length ? ": " + carbonProject.map(p => `${p.name} (${p.canonicalUrl})`).join(", ") : " — каталог хранит только публичные GitHub-репозитории"}`);

  console.log("\n== 4. Очередь (живое чтение, порядок службы) ==");
  const waiting = state.jobs.filter(job => job.status === "queued");
  console.log(`ожидающих заданий: ${waiting.length}`);
  for (const job of waiting) console.log(` · ${job.id.slice(0, 8)} ${cut(state.projects.find(p => p.id === job.projectId)?.name, 40)} · priority ${job.priority ?? 0} · создано ${job.createdAt} · пометка: ${cut(job.priorityNote, 120)}`);
})();
