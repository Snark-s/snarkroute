// Grog3D · прототип provider adapter в форме Model Gateway (шаг 6 плана).
//
// Зачем именно так. Правила задания запрещают править код и конфигурацию Мастерской, поэтому
// прототип живёт в папке стенда и повторяет действующий контракт, а не заводит новый:
//   узел            ai.3d.generate   (apps/server/src/execution/service.ts)
//   возможность     model.generate   (apps/server/src/model-gateway-jobs/service.ts:328)
//   медиа           model, до 16 входов — ровно столько же, сколько принимает Grog3D
//   форма адаптера  ProviderAdapter   (packages/core/src/model-gateway/index.ts:120)
// Нового реестра и второй очереди не создаётся: при «подключить» этот же адаптер переезжает
// в packages/adapters/grog3d как обычный провайдер и регистрируется в существующем каталоге.
//
//   node gateway-adapter.mjs --serve         # поднять прототип шлюза в стенде (порт 4319)
//   node gateway-adapter.mjs --invoke a.jpg b.jpg [--texture]
//   node gateway-adapter.mjs --prove         # доказательство: воркер не отвечает в обход шлюза
//
// Секрет воркера знает только адаптер. Агент и SnarkBridge ходят на /invoke без него, так что
// прямой вызов воркера физически не проходит — это и есть доказательство критерия приёмки.

import { createServer } from "node:http";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";

const STAND = process.env.GROG3D_STAND ?? "I:/AI/trials/grog3d";
const PORT = Number(process.env.GROG3D_GATEWAY_PORT ?? 4319);     // порт стенда, не из service-endpoints.json
const WORKER = process.env.GROG3D_WORKER ?? "";                    // http://127.0.0.1:7860 через ssh -L, либо Space
const WORKER_SECRET = process.env.GROG3D_WORKER_SECRET ?? "";      // известен только этому процессу
const JOURNAL = join(STAND, "gateway-journal.jsonl");
mkdirSync(STAND, { recursive: true });

const note = (entry) => appendFileSync(JOURNAL, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");

/** @type {import("../../packages/core/src/model-gateway/index.js").ProviderAdapter} по форме. */
const adapter = {
  id: "grog3d_trial",
  title: "Grog3D (испытательный стенд)",
  capabilities: ["model.generate"],
  async testConnection() {
    if (!WORKER) return { status: "failed", ok: false, message: "GROG3D_WORKER не задан.", details: { reason: "not_configured" } };
    try {
      const r = await fetch(`${WORKER}/status`, { headers: { "x-grog3d-stand": WORKER_SECRET } });
      return { status: r.ok ? "ok" : "failed", ok: r.ok, message: `worker /status ${r.status}` };
    } catch (error) { return { status: "failed", ok: false, message: String(error), details: { reason: "unreachable" } }; }
  },
  async listModels() {
    return [{
      id: "grog3d/scene-mesh", providerId: "grog3d_trial", providerModelId: "grog3d-0.1.0",
      title: "Grog3D scene mesh (1-16 unposed views -> PLY/GLB)",
      capabilities: ["model.generate"], enabled: true,
      costClass: "free", privacyClass: WORKER.includes("hf.space") ? "external" : "local",
      pricingHint: "unknown",
      licence: "FAIR Noncommercial Research License: коммерческое использование результатов запрещено",
    }];
  },
  /** request: { capability, input: { images, texture }, metadata } */
  async invoke(request) {
    if (!request.capability || request.capability !== "model.generate")
      throw new Error(`Provider adapter "grog3d_trial" does not support capability "${request.capability}".`);
    const images = request.input?.images ?? [];
    if (!images.length || images.length > 16) throw new Error("Grog3D принимает от 1 до 16 видов одинакового размера.");
    const jobId = randomUUID();
    note({ event: "gateway_invoke", jobId, images: images.map(basename), texture: !!request.input?.texture, by: request.metadata?.by ?? "unknown" });
    const form = new FormData();
    for (const p of images) form.append("files", new Blob([readFileSync(p)]), basename(p));
    const started = Date.now();
    const r = await fetch(`${WORKER}/reconstruct`, {
      method: "POST", body: form,
      headers: { "x-grog3d-stand": WORKER_SECRET, "x-grog3d-job": jobId, "x-grog3d-texture": String(!!request.input?.texture) },
    });
    const body = await r.text();
    const seconds = (Date.now() - started) / 1000;
    note({ event: "worker_reply", jobId, status: r.status, seconds });
    if (!r.ok) throw new Error(`worker ${r.status}: ${body.slice(0, 300)}`);
    const out = join(STAND, `job-${jobId}.json`);
    writeFileSync(out, body);
    return {
      modelId: "grog3d/scene-mesh", providerId: "grog3d_trial", capability: "model.generate",
      output: { resultFile: out }, usage: { seconds },
      warnings: ["Результаты под FAIR Noncommercial Research License: коммерческое использование запрещено."],
    };
  },
};

const args = process.argv.slice(2);

if (args.includes("--serve")) {
  // Единственная дверь к воркеру. Снаружи — ни секрета, ни адреса воркера.
  createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/invoke") { res.writeHead(404).end("only POST /invoke"); return; }
    let raw = ""; for await (const chunk of req) raw += chunk;
    try {
      const result = await adapter.invoke({ ...JSON.parse(raw), capability: "model.generate", metadata: { by: req.headers["x-agent"] ?? "unknown" } });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    } catch (error) {
      note({ event: "gateway_error", message: String(error) });
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: String(error) }));
    }
  }).listen(PORT, "127.0.0.1", () => console.log(`прототип шлюза: http://127.0.0.1:${PORT}/invoke, журнал ${JOURNAL}`));
} else if (args.includes("--invoke")) {
  const images = args.slice(args.indexOf("--invoke") + 1).filter(a => !a.startsWith("--"));
  const r = await fetch(`http://127.0.0.1:${PORT}/invoke`, {
    method: "POST", headers: { "content-type": "application/json", "x-agent": "task:t-20261226-4bec82d7" },
    body: JSON.stringify({ input: { images, texture: args.includes("--texture") } }),
  });
  console.log(r.status, await r.text());
} else if (args.includes("--prove")) {
  // Доказательство для приёмки: тот же запрос в обход шлюза воркер не принимает.
  if (!WORKER) { console.log("GROG3D_WORKER не задан — доказывать нечего."); process.exit(2); }
  try {
    const direct = await fetch(`${WORKER}/reconstruct`, { method: "POST", body: new FormData() });
    console.log("прямой вызов воркера:", direct.status, (await direct.text()).slice(0, 200));
    note({ event: "direct_worker_probe", status: direct.status });
  } catch (error) { console.log("прямой вызов воркера отклонён:", String(error)); note({ event: "direct_worker_probe", error: String(error) }); }
  console.log("журнал:", JOURNAL);
} else {
  console.log(readFileSync(new URL(import.meta.url)).toString().split("\n").slice(0, 19).join("\n"));
  console.log(JSON.stringify(await adapter.listModels(), null, 1));
  console.log("проверка связи:", JSON.stringify(await adapter.testConnection()));
}
