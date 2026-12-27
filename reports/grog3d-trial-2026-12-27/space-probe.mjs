// Grog3D · вариант А: прогон плана через официальный Space facebook/grog3d (ZeroGPU, 0 ₽).
//
// Space документирует обычные API-эндпоинты (space README: `@server.api(name="reconstruct")`
// -> POST /gradio_api/call/reconstruct, `frames`, GET /status). Этот клиент не трогает ни код,
// ни конфигурацию Мастерской: он работает в своей папке стенда.
//
//   node space-probe.mjs                      # сухой прогон: читает /status и /gradio_api/info,
//                                             # печатает сигнатуру reconstruct, НИЧЕГО не отправляет
//   node space-probe.mjs --apply --images a.jpg b.jpg [--texture]
//
// ВАЖНО (этап 2, только после «да»): --apply отправляет выбранные файлы на сервер Meta.
// Это внешний эффект: он требует резерва agent_task_effect и отдельного согласия владельца на
// передачу именно этих снимков. Лицензия FAIR Noncommercial Research распространяется и на
// результаты: коммерческое использование полученных мешей запрещено.

import { mkdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

const SPACE = process.env.GROG3D_SPACE ?? "facebook/grog3d";
const BASE = `https://${SPACE.replace("/", "-").toLowerCase()}.hf.space`;
const STAND = process.env.GROG3D_STAND ?? "I:/AI/trials/grog3d";
const args = process.argv.slice(2);
const apply = args.includes("--apply");
const texture = args.includes("--texture");
const images = args.slice(args.indexOf("--images") + 1).filter(a => !a.startsWith("--"));
const token = process.env.HF_TOKEN; // без токена идёт «крошечная» анонимная квота Space

const log = (...m) => console.log(new Date().toISOString().slice(11, 19), ...m);

async function json(path, init) {
  const r = await fetch(BASE + path, { ...init, headers: { ...(init?.headers ?? {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text.slice(0, 800) }; }
}

// 1. Готов ли Space (веса 24 ГБ качаются при старте, потом прогрев ядер).
const status = await json("/status");
log("/status", status.status, typeof status.body === "string" ? status.body.slice(0, 200) : JSON.stringify(status.body).slice(0, 300));

// 2. Сигнатуру reconstruct не выдумываем — читаем у самого Space.
const info = await json("/gradio_api/info");
const named = info.body?.named_endpoints ?? {};
for (const [name, ep] of Object.entries(named)) {
  log("эндпоинт", name, JSON.stringify((ep.parameters ?? []).map(p => `${p.parameter_name ?? p.label}:${p.type?.type ?? p.python_type?.type}`)));
}
mkdirSync(STAND, { recursive: true });
writeFileSync(join(STAND, "space-info.json"), JSON.stringify({ base: BASE, status: status.body, info: info.body }, null, 1));
log("сигнатуры сохранены в", join(STAND, "space-info.json"));

if (!apply) {
  log("сухой прогон: ничего не отправлено. Для прогона: --apply --images <файлы> [--texture]");
  process.exit(0);
}
if (!images.length) { log("нужен --images <файлы>"); process.exit(2); }

// 3. Загрузка выбранных файлов (внешний эффект!) и вызов reconstruct.
const form = new FormData();
for (const p of images) {
  const bytes = readFileSync(p);
  log("отправляю", p, statSync(p).size, "Б");
  form.append("files", new Blob([bytes]), basename(p));
}
const up = await fetch(BASE + "/gradio_api/upload", { method: "POST", body: form, headers: token ? { Authorization: `Bearer ${token}` } : {} });
const paths = await up.json();
log("/gradio_api/upload", up.status, JSON.stringify(paths));

const started = Date.now();
const call = await json("/gradio_api/call/reconstruct", {
  method: "POST",
  headers: { "content-type": "application/json" },
  // Порядок полей снят живым чтением /gradio_api/info 27.12.2026:
  // reconstruct(images, texture, chunks, cull, floaters, gravity, seed).
  // Интерьер считаем с выключенными фильтрами точек — так считали интерьерные результаты.
  body: JSON.stringify({
    data: [paths.map(p => ({ path: p, meta: { _type: "gradio.FileData" } })), texture, 1, 0, 0, false, 0],
  }),
});
log("/gradio_api/call/reconstruct", call.status, JSON.stringify(call.body).slice(0, 300));
const eventId = call.body?.event_id;
if (!eventId) { log("Space не вернул event_id — смотри space-info.json и сигнатуру"); process.exit(3); }

const stream = await fetch(`${BASE}/gradio_api/call/reconstruct/${eventId}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
const body = await stream.text();
const seconds = (Date.now() - started) / 1000;
writeFileSync(join(STAND, `reconstruct-${eventId}.sse.txt`), body);
log(`ответ за ${seconds.toFixed(1)} с, сырой поток в reconstruct-${eventId}.sse.txt`);

// 4. Скачиваем артефакты (меши/GLB) и фиксируем размеры — для шага 4 плана (проверка в DCC).
const urls = [...body.matchAll(/"url"\s*:\s*"([^"]+)"/g)].map(m => m[1]);
for (const u of [...new Set(urls)]) {
  const r = await fetch(u);
  const buf = Buffer.from(await r.arrayBuffer());
  const name = basename(new URL(u).pathname);
  writeFileSync(join(STAND, name), buf);
  log("артефакт", name, buf.length, "Б");
}
writeFileSync(join(STAND, `measure-${eventId}.json`), JSON.stringify({
  space: SPACE, images, texture, seconds, event_id: eventId,
  note: "Пиковую VRAM на ZeroGPU измерить нельзя: GPU чужой. Единственные опубликованные цифры — README Space (>=40 ГБ, резидентно ~28 ГБ).",
}, null, 1));
