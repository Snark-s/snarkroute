#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const run = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
run('add', 'reports/review-t-20261220-443c5930-6.json', 'scripts/merge-probe-443c5930-dep.cjs', 'scripts/git-commit-443c5930-6.cjs');
console.log(run('commit', '-m', `Отчёт попытки 6: пробы выполнены по-настоящему и показан продуктовый код очереди

Приёмщик просил сами доказательства, а не зелёные команды: сфокусированные наборы
прогнаны с именами тестов, мутационные, базовая, зависимостная и слияночная пробы
запущены, а не проверены синтаксисом, и названы места продуктового кода по каждому
критерию. Пробное слияние показывает, что конфликты неинтегрированной зависимости
существуют и без этой работы.

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>`));
console.log(run('log', '--oneline', '-1'));
console.log('status:', JSON.stringify(run('status', '--short')));
