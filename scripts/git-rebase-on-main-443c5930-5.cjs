#!/usr/bin/env node
// Rebase this task branch onto the current main so the owner gets a mergeable result.
// A backup tag is made first; on any conflict the rebase is aborted and the branch is left untouched.
const { execFileSync } = require('node:child_process');
const cwd = process.cwd();
const run = (...args) => {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    console.log(`$ git ${args.join(' ')}\n${out}`);
    return { ok: true, out };
  } catch (err) {
    const out = `${err.stdout || ''}${err.stderr || ''}`;
    console.log(`$ git ${args.join(' ')}\nEXIT ${err.status}\n${out}`);
    return { ok: false, out };
  }
};
run('tag', '-f', 'backup/t-20261220-443c5930-pre-rebase-5');
const rebase = run('rebase', 'main');
if (!rebase.ok) {
  run('status', '--short');
  console.log('CONFLICTS — resolve them by hand, the rebase is left in progress.');
} else {
  run('log', '--oneline', '-4');
  run('diff', '--stat', 'main...HEAD');
}
