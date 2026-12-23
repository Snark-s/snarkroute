#!/usr/bin/env node
// Read-only: does the still unintegrated dependency branch conflict with main even without this task's work?
const { execFileSync } = require('node:child_process');
try {
  const out = execFileSync('git', ['merge-tree', '--write-tree', 'main', 'agent/t-20261220-66a21d23'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  console.log(`main + зависимость: конфликтов нет (дерево ${out.trim().split('\n')[0].slice(0, 8)})`);
} catch (err) {
  const out = `${err.stdout || ''}${err.stderr || ''}`;
  const files = [...new Set(out.split('\n').filter(l => /^\d{6} /.test(l)).map(l => l.split('\t')[1]).filter(Boolean))];
  console.log(`main + зависимость: КОНФЛИКТ (exit ${err.status}) в файлах:\n- ${files.join('\n- ')}`);
}
