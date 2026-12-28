#!/usr/bin/env node
// Prototype of a SnarkRoute provider adapter for ACE Music V1 Flash.
//
// This is step 8 of the check plan: a throwaway prototype that measures how hard
// the integration is, NOT an adapter to be deployed. It deliberately lives in the
// trial folder and not in packages/adapters, and nothing in the Workshop imports it.
// The real thing would be a type-B worker per docs/CONNECTING-NEW-ENTITY.md:
// packages/adapters/ace-music (transport only) + a service wrapper + a registry
// entry, so that rule 1 holds - every model call goes through SnarkRoute 4317 and
// no agent talks to ACE Music directly. The agent skill the project offers for
// Claude Code / Gemini CLI / Cursor must NOT be installed: it would bypass 4317.
//
//   node adapter-prototype.mjs --selftest          # works with no service installed
//   node adapter-prototype.mjs --probe             # stage 2, against the real service
//   node adapter-prototype.mjs --probe --port 23765
//
// --selftest starts a stub that implements the documented contract of the service
// (docs/API.md of ACE Music: /api/identity, /api/info, /api/sessions, events, flac,
// and the loopback Host / foreign Origin rules) on the designated port, drives the
// adapter against it and checks the answers. It proves the transport, the port
// handling and the Host handling; it does not prove anything about audio quality.

import { createServer, request as httpRequest } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));

// --- the port comes from the registry, never from a guess ------------------

/**
 * ACE Music takes 23765 by default and drifts to the next free port up to 23784
 * when that one is held. A drifting port cannot be put in service-endpoints.json,
 * so the adapter always pins it: the service is started with --port and the
 * adapter reads the same number from the registry.
 */
export function resolvePort({ cliPort, registryPath, serviceName = 'ace_music' } = {}) {
  if (cliPort) return { port: Number(cliPort), source: 'cli' };
  for (const path of [registryPath, join(HERE, 'service-endpoints-fragment.json')]) {
    if (!path) continue;
    try {
      const registry = JSON.parse(readFileSync(path, 'utf8'));
      const entry = registry.services?.[serviceName];
      if (entry?.port) return { port: Number(entry.port), source: path };
    } catch { /* fall through to the next candidate */ }
  }
  throw new Error('no port for ace_music: pass --port or point --registry at service-endpoints.json');
}

// --- the adapter: transport only -------------------------------------------

export class AceMusicAdapter {
  constructor({ port, host = '127.0.0.1', timeoutMs = 600_000 } = {}) {
    this.base = `http://${host}:${port}`;
    this.timeoutMs = timeoutMs;
  }

  async #call(path, body) {
    const init = {
      method: body === undefined ? 'GET' : 'POST',
      // The service answers only a loopback Host and refuses a POST whose Origin
      // is another site. A proxy in front of it must either keep a loopback Host
      // or be named in ACEMUSIC_ALLOWED_HOSTS; this adapter talks to it directly,
      // so the Host is already loopback and no Origin is sent at all.
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    const reply = await fetch(this.base + path, init);
    const text = await reply.text();
    if (!reply.ok) {
      const error = new Error(`ACE Music ${reply.status} on ${path}: ${text.slice(0, 300)}`);
      error.status = reply.status;
      throw error;
    }
    return text ? JSON.parse(text) : null;
  }

  identity() { return this.#call('/api/identity'); }
  info() { return this.#call('/api/info'); }

  /**
   * Live capabilities, as rule 5 requires: nothing about the models is hardcoded.
   * A service that is still warming or has failed reports unavailable, and the
   * cost object stays in place even though a local worker costs nothing (rule 7).
   */
  async capabilities() {
    const [identity, info] = await Promise.all([this.identity(), this.info()]);
    return {
      provider: 'ace-music',
      service: identity.service,
      version: identity.version,
      build: identity.build,
      available: info.readiness === 'ready',
      readiness: info.readiness,
      busy: info.busy,
      runtime: { lm: info.lm_backend, precision: info.flash_precision, audio: info.audio_backend, device: info.audio_device },
      models: [{
        id: 'ace-music-v1-flash',
        kind: 'text-to-song',
        available: info.readiness === 'ready',
        outputs: ['flac', 'mp3', 'wav', 'm4a', 'opus', 'ogg'],
        cost: { provider: 'ace-music', currency: 'RUB', base: 0, note: 'local worker' },
        license: 'ACE Music v1 Flash Community License Agreement',
      }],
    };
  }

  async createSong({ caption, lyrics, duration, seed, score }) {
    const body = { caption };
    if (lyrics) body.lyrics = lyrics;
    if (duration) body.duration = duration;
    if (seed !== undefined) body.seed = seed;
    if (score) body.score = score;
    return this.#call('/api/sessions', body);
  }

  async waitForSong(id, { onFirstAudio, pollMs = 1000 } = {}) {
    let seen = 0;
    let firstAudioAt = null;
    const started = Date.now();
    for (;;) {
      const page = await this.#call(`/api/sessions/${id}/events?since=${seen}`);
      for (const event of page.events ?? []) {
        seen = event.seq;
        if (firstAudioAt === null && event.event === 'audio') {
          firstAudioAt = Date.now() - started;
          onFirstAudio?.(firstAudioAt);
        }
      }
      if (['complete', 'stopped', 'failed', 'paused'].includes(page.status)) {
        return { status: page.status, firstAudioMs: firstAudioAt, totalMs: Date.now() - started };
      }
      await new Promise((done) => setTimeout(done, pollMs));
    }
  }

  async download(id, format = 'flac') {
    const reply = await fetch(`${this.base}/api/sessions/${id}/${format}`, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!reply.ok) throw new Error(`download ${format} failed: ${reply.status}`);
    return Buffer.from(await reply.arrayBuffer());
  }
}

// --- the stub used by --selftest -------------------------------------------

function startStub(port) {
  const songs = new Map();
  const server = createServer((request, reply) => {
    const url = new URL(request.url, 'http://placeholder');
    const hostName = (request.headers.host ?? '').split(':')[0];
    const send = (code, body) => {
      reply.writeHead(code, { 'content-type': 'application/json' });
      reply.end(JSON.stringify(body));
    };

    // The two guards the real service documents.
    if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostName)) {
      return send(403, { error: 'host not allowed' });
    }
    if (request.method === 'POST' && request.headers.origin &&
        !request.headers.origin.includes('127.0.0.1') && !request.headers.origin.includes('localhost')) {
      return send(403, { error: 'origin not allowed' });
    }

    if (url.pathname === '/api/identity') return send(200, { service: 'acemusic', version: '0.4.1-stub', build: 'selftest' });
    if (url.pathname === '/api/info') {
      return send(200, {
        readiness: 'ready', busy: false, current: null, running: [], queued: [],
        lm_backend: 'vllm', flash_precision: 'int8', audio_backend: 'pytorch', audio_device: 'gpu',
        can_initialize: true, warmup_seconds: 0,
      });
    }
    if (url.pathname === '/api/sessions' && request.method === 'POST') {
      const id = 'stub' + (songs.size + 1);
      songs.set(id, { seq: 0 });
      return send(200, { id, status: 'running' });
    }
    const events = url.pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
    if (events) {
      const song = songs.get(events[1]);
      if (!song) return send(404, { error: 'unknown session' });
      song.seq += 1;
      if (song.seq === 1) return send(200, { status: 'running', events: [{ seq: 1, event: 'audio', end: 48000 }] });
      return send(200, { status: 'complete', events: [{ seq: 2, event: 'done' }] });
    }
    const audio = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(flac|mp3)$/);
    if (audio) {
      if (!songs.has(audio[1])) return send(404, { error: 'unknown session' });
      reply.writeHead(200, { 'content-type': 'audio/flac' });
      return reply.end(Buffer.from('fLaC-stub-bytes'));
    }
    return send(404, { error: 'not found' });
  });
  return new Promise((ready, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => ready(server));
  });
}

/**
 * `fetch` silently drops a Host header of its own, so the Host guard is checked
 * with a raw request - the same way a misconfigured reverse proxy would hit it.
 */
function statusWithHost(port, path, host) {
  return new Promise((done, fail) => {
    const call = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers: { Host: host } }, (reply) => {
      reply.resume();
      done(reply.statusCode);
    });
    call.on('error', fail);
    call.end();
  });
}

// --- runner -----------------------------------------------------------------

function arg(name, fallback) {
  const index = process.argv.indexOf('--' + name);
  return index === -1 ? fallback : process.argv[index + 1];
}

async function drive(adapter, { label }) {
  const checks = [];
  const check = (name, ok, detail) => { checks.push({ name, ok, detail }); console.log(`  ${ok ? 'OK  ' : 'FAIL'}  ${name}${detail ? ' - ' + detail : ''}`); };

  const identity = await adapter.identity();
  check('/api/identity names the service', identity.service === 'acemusic', `${identity.service} ${identity.version} build ${identity.build}`);

  const capabilities = await adapter.capabilities();
  check('/api/info reports readiness', typeof capabilities.readiness === 'string',
    `${capabilities.readiness}, lm ${capabilities.runtime.lm} ${capabilities.runtime.precision}, audio ${capabilities.runtime.audio}/${capabilities.runtime.device}`);
  check('capabilities carry a cost object', capabilities.models[0].cost.base === 0, 'provider cost 0, kept per rule 7');
  check('weights license is named in the capability', Boolean(capabilities.models[0].license), capabilities.models[0].license);

  if (!capabilities.available) {
    check('service is ready for a song', false, `readiness ${capabilities.readiness} - no song requested`);
    return checks;
  }

  const song = await adapter.createSong({ caption: 'Warm jazz piano, brushed drums', duration: 30, seed: 7 });
  check('POST /api/sessions accepted the job', Boolean(song.id), song.id);
  const result = await adapter.waitForSong(song.id, { onFirstAudio: (ms) => console.log(`        first audio after ${ms} ms`) });
  check('the song reached status complete', result.status === 'complete', `${result.status}, ${result.totalMs} ms total`);
  const flac = await adapter.download(song.id, 'flac');
  check('FLAC came back', flac.length > 0, `${flac.length} bytes`);

  console.log(`\n  ${label}: ${checks.filter((c) => c.ok).length}/${checks.length} checks passed`);
  return checks;
}

const port = Number(arg('port', 0)) || resolvePort({ registryPath: arg('registry') }).port;

if (process.argv.includes('--selftest')) {
  console.log(`== adapter self-test against a stub on 127.0.0.1:${port} ==`);
  const stub = await startStub(port);
  try {
    const adapter = new AceMusicAdapter({ port, timeoutMs: 15_000 });
    const checks = await drive(adapter, { label: 'self-test' });

    console.log('\n== the service guards, as documented ==');
    const foreignHost = await statusWithHost(port, '/api/identity', 'example.com');
    console.log(`  ${foreignHost === 403 ? 'OK  ' : 'FAIL'}  a foreign Host is refused - ${foreignHost}`);
    const loopbackHost = await statusWithHost(port, '/api/identity', `localhost:${port}`);
    console.log(`  ${loopbackHost === 200 ? 'OK  ' : 'FAIL'}  a loopback Host is accepted - ${loopbackHost}`);
    const foreignOrigin = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://example.com' }, body: '{}',
    });
    console.log(`  ${foreignOrigin.status === 403 ? 'OK  ' : 'FAIL'}  a POST from a foreign Origin is refused - ${foreignOrigin.status}`);

    const failed = checks.filter((c) => !c.ok).length +
      (foreignHost === 403 ? 0 : 1) + (loopbackHost === 200 ? 0 : 1) + (foreignOrigin.status === 403 ? 0 : 1);
    process.exitCode = failed === 0 ? 0 : 1;
  } finally {
    stub.close();
  }
} else if (process.argv.includes('--probe')) {
  console.log(`== adapter against the real service on 127.0.0.1:${port} ==`);
  const adapter = new AceMusicAdapter({ port });
  try {
    const checks = await drive(adapter, { label: 'probe' });
    process.exitCode = checks.every((c) => c.ok) ? 0 : 1;
  } catch (failure) {
    console.log(`  FAIL  no answer from the service on port ${port} - ${failure.cause?.code ?? failure.message}`);
    console.log('        start it with: acemusic service start --models <stand>\\models --out <stand>\\songs --port ' + port);
    process.exitCode = 1;
  }
} else {
  console.log('usage: node adapter-prototype.mjs --selftest | --probe [--port N] [--registry PATH]');
  process.exitCode = 2;
}
