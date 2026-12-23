#!/usr/bin/env node
// Second commit of attempt 5: steadier timeouts for the new queue tests, the probe scripts and the report.
const { execFileSync } = require('node:child_process');
const cwd = process.cwd();
const run = (...args) => {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    console.log(`$ git ${args.join(' ')}\n${out}`);
  } catch (err) {
    console.log(`$ git ${args.join(' ')}\nEXIT ${err.status}\n${err.stdout || ''}\n${err.stderr || ''}`);
  }
};
run('add', 'apps/server/src/agent-ops/handoff.test.ts', 'reports/review-t-20261220-443c5930-5.json',
  'scripts/baseline-probe-443c5930.cjs', 'scripts/dependency-status-443c5930.cjs',
  'scripts/git-rebase-on-main-443c5930-5.cjs', 'scripts/merge-probe-443c5930.cjs', 'scripts/git-commit-443c5930-5b.cjs');
run('commit', '-m', `Отчёт попытки 5 и запас по времени в новых проверках очереди

Новые проверки очереди ждут фактического старта исполнителя; под полным
прогоном сервера пяти секунд не хватало, поэтому ожидания и бюджеты тестов
увеличены. Поведение не менялось.

Добавлены скрипты доказательств: мутационные пробы правил очереди, базовая
проба (те же три падения каталога моделей без правок задачи), проба слияния
с незавершённой зависимостью и чтение состояния обеих зависимостей.

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>`);
run('status', '--short');
run('log', '--oneline', '-3');
