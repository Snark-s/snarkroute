#!/usr/bin/env node
// Mutation probes for the D-28 «В очередь» evidence: each one breaks exactly one rule, runs the focused tests
// that are supposed to guard it, then restores the file byte-for-byte.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const probes = [
  {
    name: 'workspace lock key is no longer normalized (the Windows case bug)',
    file: 'apps/server/src/agent-ops/tasks.ts',
    from: 'const key = normalizeLockKey(workspaceLockKey(workdir));',
    to: 'const key = workspaceLockKey(workdir);',
    cwd: 'apps/server', test: 'src/agent-ops/handoff.test.ts', filter: 'одной папке'
  },
  {
    name: 'a busy executor may be dispatched immediately again',
    file: 'apps/launcher/src/advancedDispatchModel.ts',
    from: 'if (kind) return { canSend: false, canQueue: true, reason: executor.blocker!.reason };',
    to: 'if (kind) return { canSend: true, canQueue: true, reason: executor.blocker!.reason };',
    cwd: 'apps/launcher', test: 'src/dispatchQueueView.test.ts', filter: 'Запустить сейчас'
  },
  {
    name: 'an unknown mode silently becomes a queue authorization',
    file: 'apps/server/src/routes/advanced-dispatch.ts',
    from: 'const mode = body.mode === "queue" ? "queue" : "now";',
    to: 'const mode = body.mode === "now" ? "now" : "queue";',
    cwd: 'apps/server', test: 'src/agent-ops/handoff.test.ts', filter: 'HTTP принимает'
  },
  {
    name: 'a lasting refusal keeps waiting instead of asking the owner',
    file: 'apps/server/src/agent-ops/tasks.ts',
    from: 'if (options.escalate !== false && waited >= QUEUE_ESCALATION_MS && task.state !== "blocked") {',
    to: 'if (false && options.escalate !== false && waited >= QUEUE_ESCALATION_MS && task.state !== "blocked") {',
    cwd: 'apps/server', test: 'src/agent-ops/handoff.test.ts', filter: 'постоянный отказ'
  },
];

for (const probe of probes) {
  const original = fs.readFileSync(probe.file);
  const text = original.toString('utf8');
  if (!text.includes(probe.from)) { console.log(`NEEDLE NOT FOUND for «${probe.name}» — probe aborted`); process.exit(1); }
  fs.writeFileSync(probe.file, text.replace(probe.from, probe.to));
  let status;
  try {
    execFileSync('node', ['node_modules/vitest/vitest.mjs', 'run', '--reporter=basic', probe.test, '-t', probe.filter],
      { cwd: probe.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    status = 'PASSED — the test does NOT guard this rule';
  } catch (err) {
    status = `FAILED as expected, exit ${err.status}`;
    // Keep the lines that prove WHICH assertion caught the broken rule, not just the exit code.
    const output = `${err.stdout ?? ''}${err.stderr ?? ''}`.split(/\r?\n/)
      .filter(line => /AssertionError|FAIL |Tests  |expected|×/.test(line)).slice(0, 8);
    status += output.length ? `\n    ` + output.map(line => line.trim()).join('\n    ') : '';
  } finally {
    fs.writeFileSync(probe.file, original);
  }
  const restored = fs.readFileSync(probe.file).equals(original) ? 'restored byte-for-byte' : 'RESTORE FAILED';
  console.log(`${probe.name}: ${status}; ${restored}`);
}
console.log(execFileSync('git', ['status', '--short'], { encoding: 'utf8' }) || 'working tree clean');
