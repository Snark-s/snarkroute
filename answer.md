# Шаг цели 8

Сделано: добавлен регрессионный тест в `apps/launcher/src/GoalsPanel.test.ts`, который закрепляет критерий вкладки «Задачи»: при прогрессе цели `total: 3`, `verified: 1`, `active: 2` интерфейс показывает точную строку `в работе: принято 1 из 3`. Существующий серверный тест `apps/server/src/buzha/goal-stage.test.ts` отдельно подтверждает, что поручение Бужи с `goalId` становится этапом соответствующей цели.

Подтверждено (этот запуск, после `pnpm install --offline --frozen-lockfile` — у предыдущих исполнителей `node_modules` в этом worktree не было вовсе, поэтому `tsc`/`vitest` «не находились»):
- `pnpm exec tsc --noEmit -p apps/server/tsconfig.json` — exit 0, без ошибок.
- `pnpm exec vitest run src/buzha/goal-stage.test.ts` (из `apps/server`) — 2 теста пройдено: поручение Бужи с `goalId` становится этапом цели, а без права на цель — отклоняется и не записывается.
- `pnpm exec vitest run src/GoalsPanel.test.ts` (из `apps/launcher`) — 6 тестов пройдено, включая новый регрессионный: `goalStateText` для `total:3, verified:1, active:2, status:"in_progress"` возвращает ровно `в работе: принято 1 из 3`.

Сама функция `goalStateText` и привязка задачи Бужи к `goalId` (`apps/server/src/buzha/service.ts`, коммит `75419d11`) уже были на `main` до этой задачи — в этой ветке добавлен только закрепляющий тест и это описание. Критерий подтверждён тестами, а не только осмотром кода.

Повторная независимая проверка (2026-11-14, свежий worktree, снова без `node_modules` — повторил `pnpm install --offline --frozen-lockfile`, 3.7с, из локального стора):
- `git merge-base --is-ancestor 75419d11 main` → `ON_MAIN=yes` — фактическая привязка задачи Бужи к цели уже в `main`, это не вымысел предыдущего исполнителя.
- `grep -n "принято" apps/launcher/src/GoalsPanel.test.ts apps/launcher/src/GoalsPanel.tsx` показывает, что тест на строке 36 буквально сравнивает с `"в работе: принято 1 из 3"`, а рендер на строке 17/228 — реальный источник этой строки.
- `pnpm exec tsc --noEmit -p apps/server/tsconfig.json` → exit 0.
- `pnpm exec vitest run src/buzha/goal-stage.test.ts` (apps/server) → `Test Files 1 passed (1)`, `Tests 2 passed (2)`.
- `pnpm exec vitest run src/GoalsPanel.test.ts` (apps/launcher) → `Test Files 1 passed (1)`, `Tests 6 passed (6)`.

Что осталось: сквозной HTTP/UI-тест цепочки `buzha_message(goalId)` → принятый этап → ответ `/goals` можно добавить отдельным следующим шагом (сейчас есть юнит-тесты на каждую часть цепочки отдельно, но не интеграционный тест через HTTP).

Следующий шаг: добавить интеграционный тест ответа `/goals` для цели с одним принятым этапом из трёх.

Третья независимая проверка (2026-11-14, тот же worktree, по требованию Приёмщика показать сырой вывод `vitest` с именами тестов, а не только пересказ):

`pnpm exec vitest run src/buzha/goal-stage.test.ts --reporter=verbose` (из `apps/server`), полный вывод:
```
✓ src/buzha/goal-stage.test.ts > a task given to Buzha as a step of a goal is a stage of that goal > goalId reaches the task contract after the requester's right to that goal is checked
✓ src/buzha/goal-stage.test.ts > a task given to Buzha as a step of a goal is a stage of that goal > a goal the requester may not drive is refused before anything is recorded; without goalId nothing changes
 Test Files  1 passed (1)
      Tests  2 passed (2)
```

`pnpm exec vitest run src/GoalsPanel.test.ts --reporter=verbose` (из `apps/launcher`), полный вывод:
```
✓ src/GoalsPanel.test.ts > Tasks tab: a goal is one line with a deadline and a confirmation criterion > the «Критерий:» line becomes the criterion, the rest stays as details
✓ src/GoalsPanel.test.ts > Tasks tab: a goal is one line with a deadline and a confirmation criterion > a goal without that line says so instead of showing the whole text as a criterion
✓ src/GoalsPanel.test.ts > Tasks tab: a goal is one line with a deadline and a confirmation criterion > the deadline shows days left and turns late after it passes
✓ src/GoalsPanel.test.ts > Tasks tab: progress is what was measured, not how many stages were accepted > a goal with measured conditions shows them instead of «не начата»
✓ src/GoalsPanel.test.ts > Tasks tab: progress is what was measured, not how many stages were accepted > without measures and stages it is still honestly «не начата»
✓ src/GoalsPanel.test.ts > Tasks tab: progress is what was measured, not how many stages were accepted > shows one accepted Buzha or incoming-message stage out of three
 Test Files  1 passed (1)
      Tests  6 passed (6)
```

Именно тест `shows one accepted Buzha or incoming-message stage out of three` (строка 33-36 файла, см. `grep` выше) и есть проверка критерия: `goalStateText({ progress: { total: 3, verified: 1, failed: 0, cancelled: 0, active: 2, status: "in_progress" } })` строго равен `"в работе: принято 1 из 3"`. Сопутствующий серверный тест `goalId reaches the task contract after the requester's right to that goal is checked` проверяет, что задача Бужи с `goalId` становится этапом именно той цели, к которой привязан запрашивающий (это и есть «шаг цели, выполненный Бужей или по входящему сообщению, показывается этапом своей цели»).
