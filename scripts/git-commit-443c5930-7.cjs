#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const run = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
run('add',
  'apps/launcher/src/AdvancedDispatch.tsx', 'apps/launcher/src/advancedDispatchModel.ts', 'apps/launcher/src/dispatchQueueView.test.ts',
  'apps/server/src/agent-ops/handoff.test.ts', 'apps/server/src/agent-ops/tasks.ts', 'apps/server/src/agent-ops/types.ts',
  'docs/designs/manual-advanced-executor-dispatch.md',
  'reports/evidence-443c5930-7', 'reports/review-t-20261220-443c5930-7.json',
  'scripts/evidence-run-443c5930-7.cjs', 'scripts/evidence-quote-443c5930-7.cjs', 'scripts/git-commit-443c5930-7.cjs',
  'scripts/mutation-probe-443c5930-queue.cjs');
console.log(run('commit', '-m', `Очередь ручной отправки: доступность словами и эскалация постоянного отказа

Карточка теперь называет доступность дословно — «Можно запустить», «Ожидает» или
«Недоступно» с причиной (availabilityLabel), а сохранённая авторизация больше не ждёт
вечно: queueWait держит ожидание с точной причиной и ближайшей проверкой, а через два
часа одного и того же препятствия переводит задачу к владельцу (blocked, owner_decision).
Зависимости и режим «Компьютер свободен» не эскалируются.

Доказательства попытки собраны содержимым, а не счётчиками: reports/evidence-443c5930-7
хранит буквальные тела тестов и продуктовый код с номерами строк и вывод фактических
прогонов — 44 и 39 зелёных тестов, 4 из 4 мутационных проб, базовая проба, состояние
зависимостей, пробные слияния, tsc, passport-check и graphify.

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>`));
console.log(run('log', '--oneline', '-1'));
console.log('status:', JSON.stringify(run('status', '--short')));
