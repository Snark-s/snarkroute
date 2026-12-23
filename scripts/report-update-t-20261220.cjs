#!/usr/bin/env node
// Task t-20261220-69b533fb: add the third attempt's verifiable facts to the machine-readable report.
// Keeps everything the earlier attempt measured; only appends.
const fs = require("node:fs");
const path = require("node:path");

const file = path.join(__dirname, "..", "reports", "token-economy-ranking-t-20261220-69b533fb.json");
const report = JSON.parse(fs.readFileSync(file, "utf8"));

report.updatedAt = new Date().toISOString();
report.codeChanged = {
  commit: "2b57a938",
  mergedInto: "main (fast-forward c08484c1..2b57a938)",
  why: "Очередь Технорадара брала задания строго по времени поступления; штатного интерфейса порядка не было",
  files: [
    "apps/server/src/services/tech-radar/types.ts",
    "apps/server/src/services/tech-radar/service.ts",
    "apps/server/src/routes/tech-radar.ts",
    "apps/server/src/services/tech-radar/tech-radar.test.ts",
    "apps/server/src/routes/tech-radar.test.ts",
    "apps/studio/src/features/tech-radar/TechRadar.tsx",
    "apps/studio/src/features/tech-radar/TechRadar.test.tsx",
    "docs/tech-radar.md"
  ],
  api: "POST /api/tech-radar/queue/order {jobIds, note?}",
  checks: {
    "vitest apps/server (tech-radar service + routes)": "32 passed",
    "vitest apps/studio (TechRadar)": "9 passed",
    "tsc --noEmit apps/server": "clean",
    "tsc --noEmit apps/studio": "clean",
    "node scripts/passport-check.mjs": "ПРОЙДЕНО (паспорт 2026-12-23.1, решений 51)"
  }
};
report.queueOrder = {
  appliedToLiveQueue: false,
  blockedBy: {
    call: "POST /api/agent-ops/restart {service: snarkroute}",
    status: 403,
    code: "RESTART_NOT_GRANTED",
    detail: "Перезапуск разрешён только mcp:claude-code и mcp:local-agent-mode-snarkroute-via-mcp-remote-0.15.2 (D-19); мой идентификатор task:t-20261220-69b533fb",
    peers: "ListAgents: других сессий на машине нет"
  },
  applyCommand: "node scripts/radar-queue-order-t-20261220.cjs",
  liveProbe: "POST /api/tech-radar/queue/order -> 404 (правка ещё не загружена живым сервером)",
  order: [
    { position: 1, project: "cospan", projectId: "tech_fc8c7b5e18d4d68a414212c7", jobId: "60f6c45e-67b5-46a0-aab5-af32c06c118a", why: "единственный ожидающий кандидат по теме экономии токенов (оркестрация, сравнение с agent-ops); поставлен владельцем 21.12 как гипотеза экономии" },
    { position: 2, project: "moss-vl", projectId: "tech_efa0a712d8bf3fa66a068da5", jobId: "4d714aab-b788-42c9-aa15-886173e30215", why: "единственный ожидающий кандидат в локальных исполнителях: локальная визуальная модель вместо платных вызовов на разбор рендеров" }
  ],
  untouched: "остальные 14 ожидающих заданий сохраняют порядок поступления и пометки владельца",
  effect: "порядок не запускает и не отменяет исследования: очередь по-прежнему ждёт квоту подписки"
};
report.antigravity = {
  catalogCard: "штатно невозможна: каталог хранит только публичные GitHub-репозитории, intake на antigravity.google возвращает unsupported",
  regularPath: "Белый Кролик (находки Технорадара)",
  rabbitRunAt: "2026-12-22T20:25:11.848Z",
  findings: [
    { name: "Google Antigravity Carbon Orchestrator", url: "https://antigravity.google/docs/models", verdict: "watch", why: "Закрытый облачный оркестратор с Astra как субагентом; может быть интересен для экономии токенов, но не подходит для локального запуска и имеет ограничения доступа." },
    { name: "Google Antigravity Carbon Orchestrator", url: "https://antigravity.google/docs/faq", verdict: "watch", why: "Закрытый облачный инструмент без публичного репозитория; использование обёрток agy ограничено, а доступ из РФ не подтверждён." }
  ],
  availabilityRechecked: false,
  availabilityNote: "сетевой перепроверки сегодня не было: инструмента чтения страниц нет, модельное исследование ради этого запрещено задачей"
};
report.snapshots = {
  catalogBefore: "reports/radar-snapshot-before-t-20261220-69b533fb.json",
  rabbitAntigravity: "reports/radar-rabbit-antigravity-t-20261220-69b533fb.json",
  catalogCounts: { projects: 56, jobs: 73, queued: 16, completed: 41, failed: 16 }
};
report.ownerDecisionsChanged = false;
report.cardsDeleted = false;
report.autostart = false;
report.servicesRestarted = false;

fs.writeFileSync(file, JSON.stringify(report, null, 1), "utf8");
console.log("updated", file);
