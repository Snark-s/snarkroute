import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { startLauncherControl } from './launcher-control.mjs';

test('Publisher HTTP lifecycle requires a validated owner session and preserves startup failures', async t => {
  // Isolated API: owner resolution still goes through the production requireOwner middleware.
  const api = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ identity: { kind: req.headers['x-snarkroute-owner-session'] === 'valid-owner' ? 'owner' : 'agent' } }));
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => api.close(resolve)));
  const calls = [];
  let fail = false;
  const status = { service: 'project-publisher-control', running: true, healthy: true };
  const publisher = { status: async () => status, shutdown: async () => {} };
  for (const action of ['start', 'stop', 'restart']) publisher[action] = async () => {
    calls.push(action);
    if (fail) throw new Error('Python exited with code 1');
    return status;
  };
  const launcher = await startLauncherControl({ apiPort: api.address().port, controlPort: 0, projectPublisher: publisher });
  t.after(() => launcher.close());
  const base = `http://127.0.0.1:${launcher.server.address().port}`;
  const post = (action, headers = {}) => fetch(`${base}/project-publisher/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });
  for (const action of ['start', 'stop', 'restart']) {
    assert.equal((await post(action)).status, 401);
    assert.equal((await post(action, { 'x-snarkroute-owner-session': 'invalid' })).status, 401);
    assert.equal((await post(action, { 'x-snarkroute-agent': 'test-agent' })).status, 403);
  }
  assert.deepEqual(calls, []);
  const started = await post('start', { 'x-snarkroute-owner-session': 'valid-owner' });
  assert.equal(started.status, 200);
  assert.equal((await started.json()).healthy, true);
  assert.deepEqual(calls, ['start']);
  fail = true;
  const failed = await post('start', { 'x-snarkroute-owner-session': 'valid-owner' });
  assert.equal(failed.status, 409);
  assert.equal((await failed.json()).error, 'Python exited with code 1');
});

test('An owner whose session cannot be checked is told why and still gets no rights', async t => {
  let mode = 'loading';
  const api = createServer((req, res) => {
    if (mode === 'silent') return;
    res.writeHead(mode === 'loading' ? 503 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(mode === 'loading' ? { ok: false, code: 'AGENT_OPS_LOADING' } : { ok: false, code: 'BAD_OWNER_SESSION' }));
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => { api.closeAllConnections(); return new Promise(resolve => api.close(resolve)); });
  let calls = 0;
  const publisher = { status: async () => ({}), shutdown: async () => {}, start: async () => { calls++; return {}; } };
  const launcher = await startLauncherControl({ apiPort: api.address().port, controlPort: 0, projectPublisher: publisher });
  t.after(() => launcher.close());
  const post = headers => fetch(`http://127.0.0.1:${launcher.server.address().port}/project-publisher/start`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });
  const owner = { 'x-snarkroute-owner-session': 'kept-session' };
  const loading = await post(owner);
  assert.equal(loading.status, 503); assert.match((await loading.json()).error, /ещё загружается/);
  mode = 'silent';
  const silent = await post(owner);
  assert.equal(silent.status, 503); assert.match((await silent.json()).error, /не отвечает/);
  // A refusal stays a refusal, and a request without a session learns nothing new.
  mode = 'refused';
  assert.equal((await post(owner)).status, 401);
  mode = 'loading';
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ ...owner, 'x-snarkroute-agent': 'x' })).status, 403);
  assert.equal(calls, 0);
});
