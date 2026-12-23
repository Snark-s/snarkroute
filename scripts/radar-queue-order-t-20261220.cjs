#!/usr/bin/env node
// Task t-20261220-69b533fb: set the Tech Radar research queue order through the regular API.
// Puts the token-economy candidates first and leaves every other waiting research in its arrival order.
// Starts nothing: the queue still waits for a usable subscription. Safe to re-run (same order, same result).
const base = process.env.SNARKROUTE_BASE || "http://127.0.0.1:4317";
const NOTE = "Экономия токенов (задача t-20261220-69b533fb): сначала кандидаты по экономии токенов и локальные исполнители";
// Canonical URLs, in the wanted order. Chosen because these are the only waiting research jobs inside the
// token-economy scope: cospan — orchestration compared with the existing agent-ops; moss-vl — a local visual
// model that could replace paid vision calls. The rest of the queue is creative work and keeps its order.
const WANTED = ["https://github.com/keli-wen/cospan", "https://github.com/openmoss/moss-vl"];

(async () => {
  const catalog = await (await fetch(`${base}/api/tech-radar`)).json();
  const jobIds = [];
  for (const url of WANTED) {
    const project = catalog.projects.find(item => item.canonicalUrl.toLowerCase() === url.toLowerCase());
    if (!project) { console.log("нет проекта:", url); continue; }
    const job = catalog.jobs.filter(item => item.projectId === project.id && item.status === "queued").at(-1);
    if (!job) { console.log("нет ожидающего исследования:", project.name); continue; }
    jobIds.push(job.id);
  }
  if (!jobIds.length) { console.log("нечего упорядочивать"); return; }
  const response = await fetch(`${base}/api/tech-radar/queue/order`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jobIds, note: NOTE }) });
  const body = await response.text();
  console.log("status", response.status);
  console.log(body.slice(0, 2000));
  if (response.status === 404) console.log("Правка 2b57a938 ещё не загружена: нужен перезапуск SnarkRoute (D-19).");
})();
