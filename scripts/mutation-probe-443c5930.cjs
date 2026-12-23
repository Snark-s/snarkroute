#!/usr/bin/env node
// Mutation probe: weaken dependencyReady() so a merely answered dependency counts as ready,
// re-run the focused handoff tests, then restore the file byte-for-byte.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const file = 'apps/server/src/agent-ops/tasks.ts';
const original = fs.readFileSync(file);
const text = original.toString('utf8');
const needle = '    if (child?.state !== "verified") return false;';
if (!text.includes(needle)) { console.log('NEEDLE NOT FOUND — probe aborted'); process.exit(1); }
fs.writeFileSync(file, text.replace(needle, '    if (child?.state !== "verified" && child?.state !== "awaiting_verification") return false;'));
let status = 'unknown';
try {
  execFileSync('node', ['node_modules/vitest/vitest.mjs', 'run', '--silent', '--reporter=basic', 'src/agent-ops/handoff.test.ts'],
    { cwd: 'apps/server', encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  status = 'PASSED (probe did NOT fail — the test does not guard the rule)';
} catch (err) {
  const out = `${err.stdout || ''}${err.stderr || ''}`;
  status = `FAILED as expected, exit ${err.status}`;
  console.log(out.split('\n').filter(l => /✓|×|Tests|Test Files|only after the dependency/.test(l)).join('\n'));
} finally {
  fs.writeFileSync(file, original);
}
console.log('probe result:', status);
console.log(execFileSync('git', ['diff', '--stat', '--', file], { encoding: 'utf8' }) || 'restored: git diff clean');
