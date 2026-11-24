# Результат шага

Сделан один конкретный шаг к цели «Самообучающийся выбор моделей в SnarkRoute»: существующий shadow-режим Decision Layer теперь не только агрегирует измеренное независимое качество каждой модели/движка, но и выдаёт по типу задачи (operation) рекомендацию, основанную на этих измерениях. Рекомендация — только отчёт в уже существующем `GET /api/decision-benchmarks`: production-ответ не меняется, автоматическая маршрутизация не включается, новый реестр/маршрутизатор/база не создаются. Всё читается из уже сохраняемых shadow-записей (`DecisionBenchmarkRecord.evaluationOutcome`).

Изменённые файлы (коммит `f686acb341163399c08f2937a799beec56b38a57`, 4 files changed, 199 insertions(+), 2 deletions(-)):

- `packages/core/src/decision-shadow/index.ts` — нормализация независимого verdict (`verified`/`passed`/`status`) и агрегаты `independentlyEvaluated`/`independentlyVerified`/`independentVerificationRate`; новая чистая функция `recommendDecisionBackends()` ранжирует модели по доле независимо подтверждённых результатов, затем по success rate, затем по средней задержке и размеру выборки. Модель без достаточного числа независимых проверок (по умолчанию 3) не может победить: возвращается `insufficient_evidence`.
- `packages/core/src/decision-shadow/index.test.ts` — тест Nemotron/Astra Pro/Claude Opus: при равной доле подтверждений выигрывает более быстрый, при меньшей доле — проигрывает; тест отказа рекомендовать при малой выборке.
- `apps/server/src/services/decision-runtime.ts` — `benchmarkSnapshot()` отдаёт `recommendations` рядом с прежними агрегатами (используется существующим `GET /api/decision-benchmarks`).
- `apps/server/src/routes/decisions.test.ts` — серверный тест: рекомендация строится из накопленных записей без единого вызова провайдера.

Ветка задачи `agent/t-20261123-1e264e7c`: коммит изменения `f686acb341163399c08f2937a799beec56b38a57` (`decision-shadow: recommend backends by measured independent quality`), этот файл `answer.md` добавлен в ту же ветку отдельным коммитом. Проверка состава коммита: `git show --stat f686acb3` перечисляет ровно 4 файла выше. Самодельный `.task-git` из прошлой попытки в рабочем дереве отсутствует (`existsSync('.task-git') === false`), ложных коммитов не осталось.

Чем подтверждено (прогоны в этом рабочем дереве, 2026-11-24):

- `pnpm --filter @snarkroute/core exec vitest run src/decision-shadow/index.test.ts` — 1 файл, 9/9 тестов.
- `pnpm --filter @snarkroute/server exec vitest run src/routes/decisions.test.ts` — 5/5 тестов (входит в общий прогон ниже).
- `node scripts/stage-prepare.mjs` — exit code 0 («Зависимости на месте. Пакеты рабочей области собраны.»).
- `pnpm exec tsc --noEmit -p apps/server/tsconfig.json` — exit code 0.
- `node scripts/stage-changed-tests.mjs` — exit code 0; 55 файлов, 361/361 тест. Первый прогон дал 1 падение в не связанном с изменением `src/agent-ops/foreman-integration.test.ts` (тест «pauses and resumes monitoring…», гонка `paused`/`verified`); изолированный прогон этого файла — 8/8, повторный полный прогон — 361/361. Это флейк существующего теста, не регрессия шага.

Ограничение шага: рекомендация опирается только на независимые verdict, уже лежащие в shadow-записях. Источник verdict (Приёмщик) к записи по общему ID задачи пока не подключён; токены и фактические расходы в записях отсутствуют, поэтому экономия пока не считается.

Осталось: связать verdict существующего Приёмщика и usage/cost из журналов выполнения с shadow-записью по общему ID задачи; накопить выборку реальных задач (Nemotron против Astra Pro/Claude Opus) и только после подтверждённого качества включать автоматическую маршрутизацию.

СЛЕДУЮЩИЙ ШАГ: сложный — связать verdict Приёмщика и usage/cost из существующих журналов с shadow-записями по ID задачи, без второго реестра и без включения авто-маршрутизации.
