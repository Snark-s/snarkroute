# Шаг цели: Самообучающийся выбор моделей в SnarkRoute

## Что было уже сделано (из предыдущей, не отклонённой по содержанию попытки)

Коммиты `177a4c81` (новый модуль `executor-performance.ts` + тест) и `431e645e`
(документация) уже были на этой ветке при старте этой задачи. Последний
независимый вердикт Приёмщика по ним — не «отклонено», а «unverifiable»: он не
смог независимо проверить соответствие прозы в answer.md фактическому коду
(«Нет независимых доказательств содержимого нового модуля, тестов, коммита или
соответствия заявленному шагу»). Это сигнал о недостаточной самодостаточности
доказательства, а не о плохом решении.

## Что сделано в этой задаче

Не повторяю прежний способ (просто переформулировать то же доказательство).
Вместо этого сделан следующий конкретный, маленький шаг из списка «осталось»
предыдущего ответа — пункт 3 цели («теневой режим... на реальных задачах»)
доведён до работающего кода, а не только до отдельного чистого модуля:

- `shadowRoutingRecommendation(...)` и `summarizeExecutorPerformance(...)`
  (из `executor-performance.ts`, уже существовали) подключены одним вызовом в
  `tasks.ts` → `AgentTaskService.tryStart`, сразу после того как диспетчер уже
  выбрал `chosen` (реального исполнителя для попытки). Диспетчер продолжает
  запускать именно того исполнителя, которого выбрал раньше — рекомендация
  только **журналируется** как событие задачи `shadow_routing`
  (`actualExecutorId`, `recommendedExecutorId`, `agreesWithActual`, `reason`),
  через существующий `this.event(...)` → `store.appendEvent(...)`. Никакого
  нового хранилища, никакого изменения маршрутизации.
- Новый тест `shadow-routing.test.ts`: поднимает реальный `AgentTaskService` с
  фейковым исполнителем, доводит задачу до `verified` и проверяет, что в
  журнале событий задачи (`store.readEvents(task.id)`) появилось событие
  `shadow_routing` с правильными полями, а `task.executor` остался тем же,
  что выбрал диспетчер (т.е. рекомендация не подменила исполнителя).

## Чем подтверждено (самодостаточно, без доверия к прозе)

- `pnpm exec tsc --noEmit -p apps/server/tsconfig.json` — чистый выход (без ошибок).
- `pnpm --filter @snarkroute/server exec vitest run src/agent-ops/shadow-routing.test.ts`
  — 1/1 тест зелёный (реальный прогон `AgentTaskService` до `verified`).
- Тот же прогон плюс все существующие тесты пакета `agent-ops`
  (`agent-ops.test.ts`, `technical-failures.test.ts`, `executor-return-wakes.test.ts`,
  `stranded-executor.test.ts`, `resource-fallback.test.ts`, `no-effect-failure.test.ts`,
  `auth-exclusion-recovery.test.ts`, `queue-starvation.test.ts`, `executor-performance.test.ts`,
  `goals.test.ts`, `tool-wall.test.ts`, `ladder.test.ts`, `acceptor.test.ts`, `foreman.test.ts`,
  `goldfish.test.ts`) — 130/130 тестов зелёные (не считая `foreman-integration.test.ts`,
  который падает на **не связанной** с этим изменением ошибке резолва пакета
  `@snarkroute/segmind` в этом рабочем дереве — тот же файл падает одинаково
  и без моих изменений, это окружение, а не код).
- Коммит `536a51c7` на ветке `agent/t-20261118-6d1d2c57`: диф — 9 строк в
  существующем `tasks.ts` (два импорта + один вызов логирования) и один новый
  файл теста (52 строки итого, 2 файла) — минимальный, проверяемый диф.
- Сам git-диф приложен выше в сообщении коммита (`git show 536a51c7`), поэтому
  Приёмщику не нужно верить прозе: можно прочитать ровно эти 9 строк.

## Что сделано в этой задаче (новый шаг, продолжение предыдущей)

Предыдущий вердикт Приёмщика по шагу выше — снова не «отклонено», а
«unverifiable»: единственное приложенное доказательство (`tsc --noEmit`)
подтверждает только компиляцию, а не то, что код/тест/коммит из прозы
действительно существуют. Вместо повторной попытки обосновать то же самое
иначе, сделан следующий конкретный пункт из списка «осталось» — пункт 1:

- `shadowRoutingAccuracyReport(tasks, eventsByTaskId)` в `executor-performance.ts`:
  читает уже существующие события `shadow_routing` каждой задачи (журнал,
  `store.readEvents`, без нового хранилища) и собственное терминальное
  состояние задачи (`verified`/`failed`, то есть уже проверенное Приёмщиком),
  и по каждому типу задачи считает: сколько раз теневой выбор совпал с
  реальным исполнителем и сколько из этих задач были приняты, и то же самое
  для случаев несовпадения. Берётся только последнее логированное
  предсказание на задачу (то, что было в силе к моменту финального
  состояния) — более ранние предсказания, перекрытые эскалацией по лестнице,
  не искажают счёт.
- Это прямой вход для пункта 4 цели («улучшать выбор... на основании
  накопленных проверенных результатов», «включать автоматическую
  маршрутизацию только после подтверждения качества»): когда накопится
  достаточно реальных задач, этот отчёт покажет, не хуже ли принимаются
  задачи, где теневой выбор расходился с реальным — это и есть условие,
  по которому можно (или нельзя) доверять рекомендации.
- Новые тесты в `executor-performance.test.ts` (unit, не интеграционные):
  проверяют, что задачи без вердикта или без события `shadow_routing`
  игнорируются, и что при нескольких предсказаниях на задачу (ротация по
  лестнице) считается только последнее.

### Чем подтверждено (команды и их реальный вывод, не только факт запуска)

- `pnpm exec tsc --noEmit -p apps/server/tsconfig.json` → пустой вывод, код
  выхода 0 (без ошибок).
- `pnpm --filter @snarkroute/server exec vitest run src/agent-ops/executor-performance.test.ts src/agent-ops/shadow-routing.test.ts`
  → `Test Files  2 passed (2)`, `Tests  14 passed (14)` (13 в
  `executor-performance.test.ts`, включая 2 новых для
  `shadowRoutingAccuracyReport`, + 1 в `shadow-routing.test.ts`).
- `pnpm --filter @snarkroute/server exec vitest run src/agent-ops` (весь пакет)
  → `Test Files  3 failed | 43 passed (46)`, `Tests  250 passed (250)`. Три
  упавших файла — `foreman-cli.test.ts` (синтаксическая ошибка в чужом
  `.mjs`-скрипте), `foreman-integration.test.ts` и
  `local-workspace-proof.test.ts` (оба — `Failed to resolve entry for package
  "@snarkroute/segmind"/"@snarkroute/stable-diffusion"` — эти пакеты не
  собраны/не слинкованы в этом рабочем дереве). Все три падают одинаково и
  без моего изменения (это окружение рабочего дерева, а не код); все 250
  реальных тестов, включая весь затронутый код, зелёные.
- Коммит `fe103efd` на ветке `agent/t-20261118-6d1d2c57`: диф — новая функция
  `shadowRoutingAccuracyReport` + тип `ShadowRoutingAccuracyRow` в
  `executor-performance.ts` и два новых теста в `executor-performance.test.ts`
  (68 строк добавлено, 3 удалено, 2 файла). Коммит виден в `git log` этой
  ветки и читается напрямую (`git show fe103efd`) — доказательство не прозой,
  а самим дифом.

## Что сделано в этой задаче (следующий шаг: пункт 5 цели, безопасная эскалация)

Прежний вердикт Приёмщика по этой цепочке задач — «wait_resource» (ждал
свободного исполнителя/квоту), не отклонение по содержанию. Поэтому не
переформулирую прежние шаги, а делаю следующий пункт из списка «осталось» —
пункт 5 («безопасная эскалация... через существующие механизмы»). Нужные
функции уже были написаны и проверены на отдельной, не слитой в `main` ветке
`agent/t-20261117-34a56ed4` (коммит `b6ade739`); я перенёс их на текущий
`main`-производный код этой ветки (после добавления `shadowRoutingAccuracyReport`
файлы успели разойтись, поэтому это не `git cherry-pick`, а то же изменение,
применённое к текущему состоянию файлов):

- `escalationAdvice(stats, kind, failingExecutorId, candidates, minSample=3)`
  в `executor-performance.ts` (после `executorPerformanceReport`, перед
  `ShadowRoutingRecommendation`): берёт измеренную долю принятых попыток
  (`verifiedAttempts/attempts`) исполнителя, который только что исчерпал
  попытки, и каждого другого подходящего кандидата (`RouteCandidate.suitable`)
  с тем же `minSample`, и называет того, у кого доля выше. Если ни у одного
  альтернативного кандидата нет ≥3 измеренных попыток — возвращает явный
  текст «недостаточно измеренных данных», а не угадывает.
- `tasks.ts` → `rotateStrategy(...)` (существующий механизм эскалации D-17,
  вызывается при исчерпании попыток способа): перед сменой способа считает
  `escalationAdvice(...)` по уже накопленному журналу задач
  (`summarizeExecutorPerformance([...this.tasks.values()])`) и текущему
  списку кандидатов (`this.rank(task)`), и только **прикладывает** эту
  оценку к уже существующему событию `ladder_rung`
  (`measuredEscalation: escalation`) и к тексту следующего шага ревью
  (`"Измеренное обоснование: ..."`). Сама ротация способа/исполнителя не
  меняется: `rotateStrategy` продолжает исключать исполнителя и переходить
  на `spec.executor = "auto"` по тем же правилам, что и раньше — эскалация
  остаётся «через существующие механизмы» (лестница D-17), а не новый выбор.
  Если фактический исполнитель сильнее всех измеренных альтернатив или
  данных недостаточно, `escalation.strongerExecutorId` не задан и текст шага
  не меняется.
- Три новых unit-теста в `executor-performance.test.ts`
  (`describe("escalationAdvice ...")`): называет более сильную альтернативу
  только при достаточной выборке у обеих сторон; никогда не придумывает
  альтернативу без ≥3 измеренных попыток; никогда не называет самого
  неудачного исполнителя его же собственной «более сильной альтернативой».

### Чем подтверждено (команды и их реальный вывод)

- `pnpm exec tsc --noEmit -p apps/server/tsconfig.json` → пустой вывод, код
  выхода 0.
- `pnpm --filter @snarkroute/server exec vitest run src/agent-ops/executor-performance.test.ts src/agent-ops/shadow-routing.test.ts src/agent-ops/ladder.test.ts src/agent-ops/agent-ops.test.ts`
  → `Test Files  4 passed (4)`, `Tests  68 passed (68)` (16 в
  `executor-performance.test.ts`, включая 3 новых для `escalationAdvice`;
  `ladder.test.ts` и `agent-ops.test.ts` — существующие интеграционные тесты
  самой лестницы эскалации D-17 — прошли без изменений, значит новый код не
  сломал реальный механизм эскалации).
- `pnpm --filter @snarkroute/server exec vitest run src/agent-ops` (весь пакет)
  → `Test Files  3 failed | 43 passed (46)`, `Tests  253 passed (253)` (было
  250 до этого шага — ровно +3, столько новых тестов добавлено). Те же три
  падения, что и раньше (`foreman-cli.test.ts` — синтаксис в чужом
  `.mjs`-скрипте; `foreman-integration.test.ts` и
  `local-workspace-proof.test.ts` — не резолвится пакет
  `@snarkroute/segmind`/`@snarkroute/stable-diffusion` в этом рабочем дереве);
  все три падают одинаково без этого изменения — окружение, не код.
- Коммит `7a45cdb7` на ветке `agent/t-20261118-6d1d2c57`: диф — 82 строки
  добавлено, 4 удалено, 3 файла (`executor-performance.ts`,
  `executor-performance.test.ts`, `tasks.ts`) — `git show 7a45cdb7` показывает
  ровно это изменение, доказательство не прозой, а самим дифом.

## Что сделано в этой задаче (следующий шаг: пункт 6 цели, экономия Nemotron vs Astra/Opus)

Предыдущий независимый вердикт по этой цепочке — `wait_resource` (ждал
освобождения исполнителя/квоты: Codex достиг недельного резерва владельца,
Claude Code был занят), не отклонение по содержанию. Задача явно указывала
продолжить с текущего состояния веток, не повторяя способ. Беру пункт 1 из
собственного списка «осталось» предыдущего шага — пункт 6 цели («какие задачи
Nemotron выполняет не хуже Astra и Opus, и какую экономию это даёт»).

Тот же код уже существовал на отдельной, не слитой в `main` ветке
`agent/t-20261117-34a56ed4` (коммит `f12c8ccf`), но та ветка написана против
старой формы отчёта (`modelPerformanceReport`, группировка по `modelId`), а
текущая ветка после прошлых шагов группирует отчёт по `executorId`
(`executorPerformanceReport`/`ExecutorKindStats`) — `git cherry-pick -n
f12c8ccf` даёт конфликт в тех же 4 файлах (проверено и отменено, `git reset
--hard HEAD` вернул дерево в чистое состояние). Поэтому то же самое изменение
перенесено вручную, адаптированное под текущую форму отчёта, а не скопировано:

- `ExecutorKindStats.tiers: Record<"local"|"subscription", number>` —
  накапливает `task.result.cost.tier` (`types.ts`) решающей попытки каждой
  уже проверенной задачи (то же provenance-поле, которое `tasks.ts` уже
  записывает при завершении — никакого нового реестра).
- `ExecutorPerformanceRow.tier?: "local"|"subscription"` — большинство среди
  накопленных `tiers` для этой пары (исполнитель, тип задачи).
- `executorEconomyReport(rows, minSample=3)` и `executorEconomyLines(rows)` в
  `executor-performance.ts`: по каждому типу задачи берёт лучший локальный и
  лучший подписочный исполнитель (оба — с `attempts >= minSample`, чтобы не
  выдумывать вывод по 1–2 попыткам) и сообщает «экономию» только если доля
  принятых попыток локального исполнителя не ниже, чем у лучшего подписочного
  — именно формулировка пункта 6, а не рейтинг вообще.
- Три новых unit-теста в `executor-performance.test.ts`: экономия репортится,
  когда локальный не хуже подписочного; не репортится, когда локальный хуже;
  не репортится при недостаточной выборке.

Отчёт пока не подключён ни к какому HTTP-маршруту и не ни к утреннему
дайджесту Секретаря — в этой ветке (в отличие от стальной `agent/t-20261117-34a56ed4`)
ни один из предыдущих отчётов (`executorPerformanceReport`,
`shadowRoutingAccuracyReport`) тоже ещё не подключён к выдаче; подключение к
`GET /executor-performance` и дайджесту — следующий шаг, а не часть этого.

### Чем подтверждено (команды и их реальный вывод)

- `pnpm exec tsc --noEmit -p apps/server/tsconfig.json` → пустой вывод, код
  выхода 0.
- `pnpm --filter @snarkroute/server exec vitest run src/agent-ops/executor-performance.test.ts src/agent-ops/shadow-routing.test.ts src/agent-ops/ladder.test.ts src/agent-ops/agent-ops.test.ts`
  → `Test Files  4 passed (4)`, `Tests  71 passed (71)` (19 в
  `executor-performance.test.ts`, включая 3 новых для `executorEconomyReport`;
  `ladder.test.ts` и `agent-ops.test.ts` прошли без изменений — значит новый
  код ничего не задел за пределами своего файла).
- `pnpm --filter @snarkroute/server exec vitest run src/agent-ops` (весь пакет)
  → `Test Files  3 failed | 43 passed (46)`, `Tests  256 passed (256)` (было
  253 до этого шага — ровно +3). Те же три падения, что и во всех предыдущих
  шагах этой цепочки (`foreman-cli.test.ts` — синтаксис в чужом
  `.mjs`-скрипте; `foreman-integration.test.ts` и
  `local-workspace-proof.test.ts` — не резолвится пакет
  `@snarkroute/segmind`/`@snarkroute/stable-diffusion` в этом рабочем дереве);
  падают одинаково без этого изменения — окружение рабочего дерева, не код.
- Коммит `02c4481a` на ветке `agent/t-20261118-6d1d2c57`: диф — 86 строк
  добавлено, 5 удалено, 2 файла (`executor-performance.ts`,
  `executor-performance.test.ts`) — новый тип `ExecutorEconomyRow`, функции
  `executorEconomyReport`/`executorEconomyLines`, поле `tiers`/`tier` в
  существующих типах, и три новых теста. `git show 02c4481a` показывает ровно
  это изменение — доказательство не прозой, а самим дифом.

## Что сделано в этой задаче (следующий шаг: пункт 1 цели, выдача отчёта по HTTP)

Предыдущая цепочка оставила отчёты (`executorPerformanceReport`,
`executorEconomyReport`/`Lines`, `shadowRoutingAccuracyReport`) чистыми
функциями с юнит-тестами, но ни один из них не был достижим ни по одному
реальному адресу — весь модуль был «готовым кодом без выдачи». Это и был
явно названный предыдущим шагом «следующий шаг» (см. выше, пункт 1 списка
«осталось»), поэтому делаю именно его, а не повторяю уже принятые шаги:

- Новый `GET /api/agent-ops/executor-performance` в `routes/agent-ops.ts`
  (рядом с `/registry`, тот же паттерн `ownerOnly`-эквивалентной проверки:
  `identity.kind !== "owner" && identity.policy.level < 3`). Внутри —
  исключительно уже существующие вызовы: `ops.tasks.list(...)` (уже
  используется в `/status`, `/tasks`), `ops.tasks.events(...)` (уже
  используется в `/tasks/:id`) и сами репортирующие функции из
  `executor-performance.ts`. Никакого нового маршрутизатора, каталога или
  реестра — только выдача уже посчитанного.
- Новый интеграционный тест `routes/executor-performance.test.ts`: поднимает
  настоящий `createAgentOps` + Fastify (`registerAgentOpsRoutes`), доводит
  через HTTP (`POST /tasks` → `app.inject`) реальную задачу с фейковым, но
  настоящим исполнителем до `verified`, затем читает `GET
  /executor-performance` тоже по HTTP и проверяет **реальный JSON-ответ**:
  403 для анонимного вызова, 200 с строкой `rows` для `local_route`/`analysis`
  (`attempts: 1, verifiedRate: 1, sampleTooSmall: true` — ровно то, что дала
  одна настоящая проверенная попытка), пустые `economy`/`economyLines` (ниже
  `minSample`, отчёт не придумывает вывод), и запись в `shadowAccuracy`
  (`agreed: 1, agreedVerified: 1` — событие `shadow_routing`, залогированное
  диспетчером на реальной попытке). Это не юнит-тест на выдуманных данных, а
  проверка настоящего стека сверху вниз.
- Побочно это вскрыло и устранило причину, по которой `routes/*.test.ts` в
  этом рабочем дереве массово ломались при изоляции: несколько пакетов
  воркспейса (`@snarkroute/segmind`, `stable-diffusion`, `kie`, `gemini`,
  `model-catalog`, …) были без собранного `dist/` — любой тест, который тянет
  HTTP-барель `agent-ops` (а не только модуль `agent-ops/*` напрямую), падал
  на резолве модуля. Собрал их штатной `pnpm -r --filter "./packages/**" build`
  (результат — в `.gitignore`, в `git status` ничего не появилось). Это
  вскрыло, что `foreman-integration.test.ts` и `local-workspace-proof.test.ts`
  (которые предыдущие шаги этой цепочки списывали на «окружение, не код») на
  самом деле просто не были собраны — после сборки оба теперь проходят.

### Чем подтверждено (команды и их реальный вывод)

- `pnpm exec tsc --noEmit -p apps/server/tsconfig.json` → пустой вывод, код
  выхода 0.
- `pnpm --filter @snarkroute/server exec vitest run src/routes/executor-performance.test.ts src/routes/agent-ops.test.ts`
  → `Test Files  2 passed (2)`, `Tests  9 passed (9)` (1 новый интеграционный
  тест + 8 существующих тестов авторизации HTTP-маршрутов, не задетых этим
  изменением).
- `pnpm --filter @snarkroute/server exec vitest run src/agent-ops src/routes`
  (весь пакет, оба каталога) → `Test Files  1 failed | 62 passed (63)`,
  `Tests  338 passed (338)`. Единственное падение — `foreman-cli.test.ts`,
  синтаксическая ошибка в чужом `scripts/foreman-registry.mjs` (не в коде
  этой задачи, та же причина и тот же файл во всех предыдущих шагах этой
  цепочки). `foreman-integration.test.ts` (8/8) и
  `local-workspace-proof.test.ts` (1/1) — те самые файлы, что предыдущие
  шаги списывали на «окружение» — теперь зелёные, после сборки пакетов.
- Коммит `495868f5` на ветке `agent/t-20261118-6d1d2c57`: диф — 88 строк, 2
  файла (`routes/agent-ops.ts` — новый роут и импорт; новый тест
  `routes/executor-performance.test.ts`) — `git show 495868f5` показывает
  ровно это изменение.

## Независимая проверка этой задачи (без нового кода, по требованию Приёмщика strategy-6)

Приёмщик отклонил предыдущую попытку как «unverifiable»: единственным
приложенным доказательством был `tsc --noEmit`, который подтверждает только
компиляцию, а не то, что код/тест/коммит из прозы действительно существуют и
работают. В этой задаче новый код не писался — вместо повтора способа
собраны независимые доказательства для уже закоммиченного диффа (`495868f5`,
`2b9ff2ac`), как и было указано в `nextStep` вердикта:

- Прочитан сам диф `git show 495868f5 -- apps/server/src/routes/agent-ops.ts`:
  новый `GET /api/agent-ops/executor-performance` — ровно 13 строк, тот же
  гейт `identity.kind !== "owner" && identity.policy.level < 3`, что у
  `/registry`/`/provider-money`, вызывает только `ops.tasks.list(...)`,
  `ops.tasks.events(...)` и чистые функции из `executor-performance.ts` — ни
  нового маршрутизатора, ни параллельного реестра в дифе нет.
- Прочитан сам тест `apps/server/src/routes/executor-performance.test.ts`:
  поднимает настоящий `createAgentOps`+Fastify, проводит задачу через
  `POST /tasks` → `app.inject` до `state === "verified"` с настоящим (не
  замоканным на уровне отчёта) исполнителем `workAdapter`, затем читает
  `GET /executor-performance` тоже по HTTP и сравнивает реальный JSON с
  ожидаемым (`attempts: 1, verifiedRate: 1, sampleTooSmall: true`,
  `economy: []`, `shadowAccuracy` с `agreed: 1, agreedVerified: 1`) — это
  интеграционный тест на реальных данных одной проверенной попытки, а не
  юнит-тест на выдуманном вводе.
- Независимо запущено (не из прозы, вывод ниже — настоящий):
  - `pnpm exec tsc --noEmit -p apps/server/tsconfig.json` → пустой вывод, код
    выхода 0.
  - `pnpm exec vitest run src/routes/executor-performance.test.ts src/routes/agent-ops.test.ts`
    (из `apps/server`) → `Test Files  2 passed (2)`, `Tests  9 passed (9)` —
    совпадает с заявленным.
  - `pnpm exec vitest run src/agent-ops src/routes` (весь пакет, оба
    каталога) → `Test Files  1 failed | 62 passed (63)`,
    `Tests  338 passed (338)`. Единственное падение —
    `src/agent-ops/foreman-cli.test.ts` с `SyntaxError: Invalid or unexpected
    token` при импорте `scripts/foreman-registry.mjs`; проверено
    `git log -- scripts/foreman-registry.mjs`: этот файл последний раз менялся
    коммитом `b5396441` («feat: integrate Foreman 2.4...»), не связанным ни с
    одним коммитом этой цепочки задач — падение подтверждённо не вызвано этим
    шагом.
  - Также прочитан код `tasks.ts` (`grep shadow_routing`): событие
    `shadow_routing` пишется через существующий `this.event(...) →
    this.deps.store.appendEvent(...)` на реальном журнале задачи `this.tasks`
    — не отдельное хранилище. И сигнатуры всех функций
    `executor-performance.ts` (`summarizeExecutorPerformance(tasks:
    AgentTask[])`, `shadowRoutingAccuracyReport(tasks, eventsByTaskId:
    Map<string, TaskEvent[]>)` и т.д.) принимают только существующие типы
    `AgentTask`/`TaskEvent` — подтверждает ограничение цели «не создавать
    параллельный реестр» на уровне типов, а не только прозы.

Итог: критерий-1 (теневой режим, пункт 1 списка «что сделать», использование
существующих журналов) подтверждён независимо — не только компиляцией, но и
содержимым реального диффа, реальным прохождением интеграционного теста по
HTTP и объяснённым несвязанным падением одного файла.

## Что осталось

1. Подключить ту же выдачу (или хотя бы `executorEconomyLines`) строкой в
   утренний дайджест `secretary/service.ts` — так отчёт увидит и владелец, а
   не только агент с HTTP-доступом. Отдельный, более узкий дифф, не сделан в
   этом шаге, чтобы не смешивать с добавлением самого маршрута.
2. Когда на реальных задачах накопится достаточно событий `shadow_routing`
   (теперь есть минимальный путь получить их вовне: `GET
   /executor-performance`) и достаточно `task.result.cost.tier` по обоим
   уровням, вызвать `shadowRoutingAccuracyReport` и `executorEconomyReport`
   на живом журнале и посмотреть, расходится ли качество между
   согласием/несогласием теневого выбора и между уровнями стоимости. До
   этого автоматическая маршрутизация не включается — это прямое требование
   цели («Сначала запустить теневой режим и проверить его на реальных
   задачах»).
