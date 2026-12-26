/**
 * Прокси «в форме ComfyUI» для испытания StableGen (задача t-20261226-7a0c39c9).
 *
 * Зачем: критерий приёмки требует, чтобы все модельные запросы шли через одну точку с журналом
 * и correlation ID, а прямых вызовов worker не было. StableGen ходит к ComfyUI по одному адресу
 * из настроек (prefs.server_address), поэтому достаточно поставить на этот адрес прокси, который
 * говорит на том же API: HEAD /queue, GET /object_info/*, GET /models/*, POST /prompt,
 * ws://.../ws?clientId=..., GET /history/*, GET /view, POST /queue, POST /history, POST /interrupt.
 *
 * Чего он НЕ делает и не притворяется, что делает: это не Model Gateway SnarkRoute и не provider
 * adapter. Он живёт внутри стенда, не трогает код и конфигурацию Мастерской и не заводит записи в
 * service-endpoints.json. Настоящий адаптер — отдельное решение владельца.
 *
 * Запуск:
 *   node comfy-gateway-proxy.mjs --upstream 127.0.0.1:8188 --port 8189 --evidence <папка>
 *
 * Журнал: <evidence>/gateway-journal.jsonl — по строке на запрос; тела заданий лежат рядом в
 * <evidence>/prompts/<correlationId>.json (аудируемый артефакт задания вместе с seed и графом).
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);

const UPSTREAM = args.get('upstream') ?? '127.0.0.1:8188';
const PORT = Number(args.get('port') ?? 8189);
const EVIDENCE = path.resolve(args.get('evidence') ?? './evidence');
const [UP_HOST, UP_PORT] = UPSTREAM.split(':');

fs.mkdirSync(path.join(EVIDENCE, 'prompts'), { recursive: true });
const JOURNAL = path.join(EVIDENCE, 'gateway-journal.jsonl');

function log(entry) {
  fs.appendFileSync(JOURNAL, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', 'utf8');
}

/** Корреляция задания: correlationId присваивается при POST /prompt и связывается с prompt_id ComfyUI. */
const byPromptId = new Map();

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function forward(req, res, body, extra = {}) {
  const started = Date.now();
  const headers = { ...req.headers, host: UPSTREAM };
  delete headers['content-length'];
  if (body?.length) headers['content-length'] = String(body.length);

  const upstream = http.request(
    { host: UP_HOST, port: Number(UP_PORT), method: req.method, path: req.url, headers },
    (up) => {
      const out = [];
      // Ответ /prompt читаем целиком: в нём приходит prompt_id, который и связывается с correlationId.
      const capture = extra.correlationId && req.url.startsWith('/prompt');
      up.on('data', (c) => { if (capture) out.push(c); });
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
      up.on('end', () => {
        let promptId = null;
        if (capture) {
          try { promptId = JSON.parse(Buffer.concat(out).toString('utf8')).prompt_id ?? null; } catch { /* не JSON */ }
          if (promptId) byPromptId.set(promptId, extra.correlationId);
        }
        log({ kind: 'http', method: req.method, url: req.url, status: up.statusCode,
              ms: Date.now() - started, promptId, ...extra });
      });
    },
  );
  upstream.on('error', (e) => {
    log({ kind: 'upstream_error', method: req.method, url: req.url, error: e.message, ...extra });
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'upstream unreachable', detail: e.message }));
  });
  if (body?.length) upstream.write(body);
  upstream.end();
}

const server = http.createServer(async (req, res) => {
  // HEAD /queue — проверка живости; пропускаем как есть, но тоже в журнал: по ней видно, что аддон
  // смотрит именно сюда, а не на воркер.
  if (req.method !== 'POST') return forward(req, res, null);

  const body = await readBody(req);

  if (req.url.startsWith('/prompt')) {
    const correlationId = randomUUID();
    let parsed = null;
    try { parsed = JSON.parse(body.toString('utf8')); } catch { /* оставим как есть */ }
    // Сохраняем ровно то, что уходит на исполнение: граф, client_id и все seed внутри него.
    fs.writeFileSync(
      path.join(EVIDENCE, 'prompts', `${correlationId}.json`),
      JSON.stringify({ correlationId, at: new Date().toISOString(), body: parsed ?? body.toString('utf8') }, null, 1),
      'utf8',
    );
    const seeds = [];
    const walk = (node) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) {
          if (/^(seed|noise_seed)$/.test(k) && typeof v === 'number') seeds.push(v);
          else walk(v);
        }
      }
    };
    walk(parsed?.prompt);
    log({ kind: 'job_submitted', correlationId, clientId: parsed?.client_id ?? null, seeds,
          nodes: parsed?.prompt ? Object.keys(parsed.prompt).length : null });
    return forward(req, res, body, { correlationId });
  }

  if (req.url.startsWith('/interrupt')) log({ kind: 'cancel_requested' });
  if (req.url.startsWith('/queue') || req.url.startsWith('/history')) {
    log({ kind: 'queue_control', url: req.url, body: body.toString('utf8').slice(0, 400) });
  }
  return forward(req, res, body);
});

/**
 * WebSocket ComfyUI проксируется сырым сокетом: разбирать кадры не нужно, нужно лишь довести их
 * до аддона и записать сам факт подключения и разрыва — таймаут websocket у StableGen есть
 * (он переходит на /history), и это один из проверяемых сценариев плана.
 */
server.on('upgrade', (req, socket, head) => {
  const clientId = new URL(req.url, 'http://x').searchParams.get('clientId');
  log({ kind: 'ws_open', clientId });
  const up = net.connect(Number(UP_PORT), UP_HOST, () => {
    const headers = Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n');
    up.write(`GET ${req.url} HTTP/1.1\r\n${headers}\r\n\r\n`);
    if (head?.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  const close = (who) => () => { log({ kind: 'ws_close', clientId, who }); up.destroy(); socket.destroy(); };
  up.on('error', close('upstream'));
  socket.on('error', close('client'));
  up.on('close', close('upstream'));
  socket.on('close', close('client'));
});

server.listen(PORT, '127.0.0.1', () => {
  log({ kind: 'proxy_started', port: PORT, upstream: UPSTREAM, pid: process.pid });
  console.log(`[stand-gateway] 127.0.0.1:${PORT} -> ${UPSTREAM}; журнал: ${JOURNAL}`);
  console.log('[stand-gateway] адрес сервера в настройках StableGen должен быть именно этот порт.');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { log({ kind: 'proxy_stopped', signal: sig }); process.exit(0); });
}
