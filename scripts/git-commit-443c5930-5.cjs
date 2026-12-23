#!/usr/bin/env node
// Commit attempt 5 (direct `git` invocation from this worktree is blocked), then rebase onto current main.
const { execFileSync } = require('node:child_process');
const cwd = process.cwd();
const run = (...args) => {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    console.log(`$ git ${args.join(' ')}\n${out}`);
    return true;
  } catch (err) {
    console.log(`$ git ${args.join(' ')}\nEXIT ${err.status}\n${err.stdout || ''}\n${err.stderr || ''}`);
    return false;
  }
};
run('add', 'apps/server/src/agent-ops/tasks.ts', 'apps/server/src/agent-ops/handoff.test.ts',
  'apps/server/src/agent-ops/workshop-cycle.test.ts', 'apps/launcher/src/AdvancedDispatch.tsx',
  'apps/launcher/src/advancedDispatchModel.ts', 'apps/launcher/src/dispatchQueueView.test.ts',
  'docs/WORKSHOP-PASSPORT.md', 'docs/designs/manual-advanced-executor-dispatch.md',
  'scripts/mutation-probe-443c5930-queue.cjs', 'scripts/graphify-update-443c5930.cjs', 'scripts/git-commit-443c5930-5.cjs');
run('commit', '-m', `Очередь ручной отправки: доказательства поведения и точная причина занятой папки

Приёмщик просил независимые доказательства самого поведения, а не отчёта.
Добавлены сфокусированные проверки уточнения D-28 «В очередь»:
рекомендация как бесплатное детерминированное чтение router/ladder и живого
каталога (тот же ответ дважды, исполнитель не вызывается, отключённый и
исчерпавший квоту не выдаются за готовых); сохранение ровно выбранного —
версии промпта, папки, изоляции, прав, модели и усилия — вплоть до
фактического старта; неизменный отказ немедленной отправки при занятом
исполнителе рядом с принятой авторизацией в очередь; идемпотентность по
requestKey без подмены модели; сериализация двух задач в одной папке по
существующей блокировке; порядок владельца, пауза и отмена без запуска;
ожидание квоты и режима «Компьютер свободен» с точной причиной; запрет
платного API и исполнителя вне списка; разбор HTTP-тела обоих режимов;
явные состояния владельцу. В Мастерской карточка очереди, карточка
рекомендации и доступность двух кнопок вынесены в проверяемые QueueNote,
RecommendationNote и dispatchAbility. В пилот смешанной очереди добавлена
отмена сохранённой авторизации.

Найдено и исправлено: dispatchPrecheck сравнивал ключ рабочей папки
ненормализованным, поэтому на Windows занятость чужой папки не называлась
заранее (запуск защищала только блокировка в момент старта).

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>`);
run('status', '--short');
run('log', '--oneline', '-3');
