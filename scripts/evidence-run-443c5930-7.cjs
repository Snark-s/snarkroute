#!/usr/bin/env node
// Attempt 7: actually RUN the focused tests and the probes and keep their verbatim output as files,
// so the Acceptor reads the output itself instead of a retelling. No product code is changed here.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'reports', 'evidence-443c5930-7');
fs.mkdirSync(outDir, { recursive: true });

const vitest = 'node_modules/vitest/vitest.mjs';
const runs = [
  {
    file: 'server-queue-tests.txt',
    cmd: 'node',
    args: ['../../' + vitest, 'run', '--reporter=verbose', 'src/agent-ops/handoff.test.ts', 'src/agent-ops/workshop-cycle.test.ts'],
    cwd: 'apps/server',
  },
  {
    file: 'launcher-queue-tests.txt',
    cmd: 'node',
    args: ['../../' + vitest, 'run', '--reporter=verbose', 'src/dispatchQueueView.test.ts', 'src/advancedDispatchModel.test.ts', 'src/tasksModel.test.ts'],
    cwd: 'apps/launcher',
  },
  { file: 'tsc-server.txt', cmd: 'node', args: ['../../node_modules/typescript/bin/tsc', '--noEmit', '-p', 'tsconfig.json'], cwd: 'apps/server' },
  { file: 'tsc-launcher.txt', cmd: 'node', args: ['../../node_modules/typescript/bin/tsc', '--noEmit', '-p', 'tsconfig.json'], cwd: 'apps/launcher' },
  { file: 'mutation-probe.txt', cmd: 'node', args: ['scripts/mutation-probe-443c5930-queue.cjs'], cwd: '.' },
  { file: 'baseline-probe.txt', cmd: 'node', args: ['scripts/baseline-probe-443c5930.cjs'], cwd: '.' },
  { file: 'dependency-status.txt', cmd: 'node', args: ['scripts/dependency-status-443c5930.cjs'], cwd: '.' },
  { file: 'merge-probe-main.txt', cmd: 'node', args: ['scripts/merge-probe-443c5930.cjs'], cwd: '.' },
  { file: 'merge-probe-dep.txt', cmd: 'node', args: ['scripts/merge-probe-443c5930-dep.cjs'], cwd: '.' },
];

const only = process.argv.slice(2);
for (const run of runs) {
  if (only.length && !only.includes(run.file)) continue;
  const started = Date.now();
  const res = spawnSync(run.cmd, run.args, {
    cwd: path.join(root, run.cwd),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  const header = [
    `$ cd ${run.cwd} && ${run.cmd} ${run.args.join(' ')}`,
    `exit code: ${res.status}${res.error ? ' error: ' + res.error.message : ''}`,
    `duration: ${((Date.now() - started) / 1000).toFixed(1)} s`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(outDir, run.file), header + (res.stdout || '') + (res.stderr || ''));
  console.log(`${run.file}: exit ${res.status} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
}
const status = spawnSync('git', ['status', '--short'], { cwd: root, encoding: 'utf8' });
console.log('git status after the probes:\n' + (status.stdout.trim() || 'working tree clean (besides the new evidence files)'));
