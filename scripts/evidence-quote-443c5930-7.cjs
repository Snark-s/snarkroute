#!/usr/bin/env node
// Attempt 7: puts the literal test bodies and product code the Acceptor asked to see into one evidence file,
// quoted straight from the working tree with real line numbers (no retelling).
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const blocks = [
  ['Тесты очереди на сервере (весь блок D-28 «В очередь»)', 'apps/server/src/agent-ops/handoff.test.ts', 569, 828],
  ['Тесты карточки и кнопок в Мастерской (весь файл)', 'apps/launcher/src/dispatchQueueView.test.ts', 1, 106],
  ['Отличие сохранённой авторизации от паузы владельца', 'apps/launcher/src/tasksModel.test.ts', 191, 215],
  ['Продуктовый код: ожидание очереди, эскалация, зависимости, папки, busy, квота, RAM/VRAM, режим компьютера', 'apps/server/src/agent-ops/tasks.ts', 586, 652],
  ['Продуктовый код: повторный precheck — те же проверки, что делает старт', 'apps/server/src/agent-ops/tasks.ts', 484, 503],
  ['Продуктовый код: запрет повторной отправки при неоднозначном исходе', 'apps/server/src/agent-ops/tasks.ts', 423, 443],
  ['Продуктовый код: порядок и приоритет очереди во view владельца', 'apps/server/src/agent-ops/tasks.ts', 355, 365],
  ['Продуктовый код: отзыв и остановка (владелец снимает сохранённую авторизацию)', 'apps/server/src/agent-ops/tasks.ts', 651, 676],
  ['Продуктовый код: статусы владельца целиком, «Выполняется» только при подтверждённом приёме', 'apps/server/src/agent-ops/handoff.ts', 183, 222],
  ['Продуктовый код: бесплатная детерминированная рекомендация', 'apps/server/src/agent-ops/advanced-transports.ts', 85, 112],
  ['Продуктовый код: кнопка «Выбрать рекомендацию» только пишет выбор; доступность и две кнопки', 'apps/launcher/src/AdvancedDispatch.tsx', 156, 162],
  ['Продуктовый код: доступность одним словом и две кнопки', 'apps/launcher/src/AdvancedDispatch.tsx', 250, 262],
  ['Продуктовый код: разбор режима — неизвестное не становится очередью', 'apps/server/src/routes/advanced-dispatch.ts', 74, 82],
  ['Продуктовый код: доступность как её читает владелец', 'apps/launcher/src/advancedDispatchModel.ts', 91, 125],
];

const out = [
  '# Доказательства попытки 7: содержимое проверок и продуктового кода',
  '',
  'Файл собран скриптом `scripts/evidence-quote-443c5930-7.cjs` прямо из рабочего дерева: это буквальный текст,',
  'а не пересказ. Вывод фактических прогонов — в `reports/evidence-443c5930-7/*.txt`.',
  '',
];
for (const [title, file, from, to] of blocks) {
  const lines = fs.readFileSync(path.join(root, file), 'utf8').split(/\r?\n/);
  out.push(`## ${title}`, '', `\`${file}:${from}-${to}\``, '', '```ts');
  for (let n = from; n <= Math.min(to, lines.length); n++) out.push(`${n}\t${lines[n - 1]}`);
  out.push('```', '');
}
const target = path.join(root, 'reports', 'evidence-443c5930-7', 'quoted-code-and-tests.md');
fs.writeFileSync(target, out.join('\n'));
console.log(`${target}: ${out.length} строк`);
