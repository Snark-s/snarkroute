#!/usr/bin/env node
// Read-only trial merge: does this branch conflict with the still unintegrated dependency branch?
const { execFileSync } = require('node:child_process');
for (const ref of ['agent/t-20261220-66a21d23', 'main']) {
  try {
    const out = execFileSync('git', ['merge-tree', '--write-tree', 'HEAD', ref], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    console.log(`${ref}: конфликтов нет (дерево ${out.trim().split('\n')[0].slice(0, 8)})`);
  } catch (err) {
    const out = `${err.stdout || ''}${err.stderr || ''}`;
    const files = [...new Set(out.split('\n').filter(l => /^(CONFLICT|Auto-merging)/.test(l) || /\t/.test(l)).slice(0, 10))];
    console.log(`${ref}: КОНФЛИКТ (exit ${err.status})\n${files.join('\n')}`);
  }
}
