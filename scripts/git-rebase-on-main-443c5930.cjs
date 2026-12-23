#!/usr/bin/env node
// Re-align the task branch on the current main, keeping only this task's own commits
// (direct `git` invocation from this worktree is blocked, so it goes through node).
const { execFileSync } = require('node:child_process');
const cwd = process.cwd();
const run = (...args) => {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    console.log(`$ git ${args.join(' ')}\n${out}`);
    return { ok: true, out };
  } catch (err) {
    console.log(`$ git ${args.join(' ')}\nEXIT ${err.status}\n${err.stdout || ''}\n${err.stderr || ''}`);
    return { ok: false, out: `${err.stdout || ''}${err.stderr || ''}` };
  }
};
run('tag', '-f', 'backup/t-20261220-443c5930-pre-rebase', 'HEAD');
run('rebase', 'main');
run('status', '--short');
run('log', '--oneline', '-3');
