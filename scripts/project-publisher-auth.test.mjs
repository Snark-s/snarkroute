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
