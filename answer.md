# Шаг цели 8

Сделано: добавлен регрессионный тест в `apps/launcher/src/GoalsPanel.test.ts`, который закрепляет критерий вкладки «Задачи»: при прогрессе цели `total: 3`, `verified: 1`, `active: 2` интерфейс показывает точную строку `в работе: принято 1 из 3`. Существующий серверный тест `apps/server/src/buzha/goal-stage.test.ts` отдельно подтверждает, что поручение Бужи с `goalId` становится этапом соответствующей цели.

Подтверждено:
- Предыдущий исполнитель запустил `apps/launcher/node_modules.root-link/.bin/tsc.cmd --noEmit -p apps/server/tsconfig.json` — exit 0.
- В текущем запуске обязательная команда `pnpm exec tsc --noEmit -p apps/server/tsconfig.json` воспроизвела инфраструктурный сбой: `Command "tsc" not found`; поэтому её прохождение не заявляется.
- Точечный Vitest также не запущен: `pnpm exec vitest run apps/launcher/src/GoalsPanel.test.ts` завершается до тестов с `Command "vitest" not found` из-за неполного `node_modules` изолированного worktree.

Что осталось: восстановить зависимости worktree и независимо прогнать обязательные TypeScript/Vitest-проверки. Сквозной HTTP/UI-тест цепочки `buzha_message(goalId)` → принятый этап → `/goals` можно добавить отдельным следующим шагом.

Следующий шаг: добавить интеграционный тест ответа `/goals` для цели с одним принятым этапом из трёх.
