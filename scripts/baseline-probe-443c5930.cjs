#!/usr/bin/env node
// Checks whether the three failing model-catalog tests fail because of this task's only product change in the
// server (the normalized workspace lock key). The line is reverted to main's version, the two files are run, then
// the file is restored byte-for-byte.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const file = 'apps/server/src/agent-ops/tasks.ts';
const original = fs.readFileSync(file);
const text = original.toString('utf8');
const mine = 'const key = normalizeLockKey(workspaceLockKey(workdir));';
if (!text.includes(mine)) { console.log('NEEDLE NOT FOUND — probe aborted'); process.exit(1); }
fs.writeFileSync(file, text.replace(mine, 'const key = workspaceLockKey(workdir);'));
let summary = '';
try {
  summary = execFileSync('node', ['node_modules/vitest/vitest.mjs', 'run', '--reporter=basic', 'test/models-api.test.ts', 'test/model-routing-integration.test.ts'],
    { cwd: 'apps/server', encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
} catch (err) { summary = `${err.stdout || ''}${err.stderr || ''}`; }
finally { fs.writeFileSync(file, original); }
console.log(summary.split('\n').filter(line => /Tests |Test Files|FAIL/.test(line)).join('\n'));
console.log('restored:', fs.readFileSync(file).equals(original) ? 'byte-for-byte' : 'RESTORE FAILED');
