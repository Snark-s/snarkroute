# Облачные исполнители очереди: OpenCode и API-модели каталога

Дата: 2026-11-20. Ветка: `build/2026-11-20-api-executors`. Связанные решения: D-03, D-10, D-14, D-16, D-17, D-18, D-20, R-01.

## 1. Задача и ограничения

19.11.2026 очередь агентов почти весь день стояла. Из семи исполнителей четыре работают по подпискам
(`codex_cli`, `claude_code`, `buzha_codex`, `buzha_claude`) и упираются в резервы владельца
(Codex неделя 67 %, Claude 5 ч 73 %), три остальных (`local_route`, `jabberwock`, `buzha_local`) —
слабая локальная `qwen3:8b` (8K, без веба). API-модели работают только советчиками консилиума (D-17)
и рецензентами (D-18, D-20).

Нужно, чтобы работа не стояла, когда подписки закрыты:

1. **OpenCode** — агентная CLI вроде Codex — исполнителем очереди с моделью
   `opencode/deepseek-v4.1-flash-free` (бесплатно через OpenCode Zen; лимиты есть, бесплатность временная).
2. **API-модели общего каталога** (OpenRouter, Polza, Segmind…) исполнителями с инструментами над файлами
   рабочей папки. Бесплатные (`modelCostTier = free`) — сразу; платные — только по D-17/D-20.
3. **Маршрутизатор** предпочитает подписку, пока она открыта, а бесплатного исполнителя берёт, когда
   подписки закрыты; условие `requirements.web` учитывается.

Ограничения: все модельные вызовы API идут через Model Gateway SnarkRoute (R-01); нового реестра моделей,
исполнителей или задач не заводится (D-10); скрытые владельцем модели (`model-exposure`) не выбираются;
платный вызов только с известной ценой, недельным лимитом провайдера и резервом в `ProviderSpendService`
до вызова и списанием после; задачи `quality: "high"` остаются за подписками (источник владельца:
«сравнение с Claude Opus воспринимать осторожно»).

## 2. Решение

### 2.1 Уровни стоимости исполнителя

`ExecutorProfile.costTier` расширяется: `"local" | "subscription" | "free" | "paid"` (тип `ExecutorTier`).
Тот же тип получают `RouteCandidate.tier`, `ModelCall.tier`, `TaskResult.cost.tier`, параметры
`QuotaLedger.availability/automationAllowance/coverage`. Сохранённые задачи совместимы: старые значения
остаются допустимыми, новые поля не обязательны. `TaskResult.cost.providerCost` становится числом
(было литерал `0`), чтобы платный исполнитель мог записать фактический расход.

Журнал квот для `free`/`paid` не применяет подписочных порогов (у них нет семейства подписки): действуют
занятость исполнителя (`maxConcurrentPerExecutor`, по умолчанию 1), паузы после `rate_limited`/`quota_exhausted`
(провайдер вернул 429 или «лимит») и общая пауза владельца `limits.cloudExecutorsEnabled === false`
(«облачные исполнители выключены владельцем»; переключатель — в панели «Лимиты подписочных агентов»,
`GET/PUT /api/agent-ops/automation-policy`). Новых счётчиков запусков нет (D-14).

### 2.2 Разрешение агентам

`profile.permissionBase` принимает строку или список. Новые исполнители разрешены агенту, если его политика
разрешает `codex_cli` или `claude_code` (тот, кому можно отправлять код в облачную подписку, может
отправлять его и в бесплатное облако) либо сам id исполнителя. Проверка вынесена в одну функцию
`executorPermitted(policy, adapter)` и используется маршрутизатором и каталогом. Явный список
`spec.allowedExecutors` по-прежнему сравнивается по точным id: этапы целей, закреплённые за
`["codex_cli","claude_code"]` с `quality:"high"`, облачные исполнители не получают. С 20.11.2026 так закрепляются
не все этапы: простой шаг (по строке «СЛЕДУЮЩИЙ ШАГ: простой» прошлого принятого этапа или цель-текст) идёт с
`quality:"normal"` без списка, труднообратимый, межмодульный, неизвестного размера и после непринятого — по-прежнему
(`codeStepQuality` в `agent-ops/goal-driver.ts`).

### 2.3 Порядок в маршрутизаторе

Жёсткие фильтры прежние (тип задачи, правка файлов, `requirements.web` + `permissions.network`, контекст,
качество, разрешения). Облачные исполнители (`opencode_cli`, `api_free`, `api_paid`) работают только в рабочей
папке задачи (`profile.requiresWorkspace`): задача без `workspace` их не получает, причина — «работает только в
рабочей папке задачи (workspace), а у задачи её нет», и текстовая задача остаётся локальной модели. Сортировка прежняя (подходит → явный выбор → доступен сейчас), а уровень стоимости
теперь ранжируется списком вместо «свой/чужой»:

- предпочтение `subscription` (обычное): `subscription → free → local → paid`;
- предпочтение `local` (свободное расписание владельца): `local → subscription → free → paid`.

Так при открытой подписке выигрывает подписка; при закрытой (недоступна по журналу квот) — бесплатный
облачный исполнитель, он сильнее локальной 8B-модели; локальный остаётся раньше облака в свободные часы.

`paid` дополнительно подходит только когда: задача на ступени лестницы `council` или `top`
(`RoutingInput.rung`, берётся из `task.ladder.rung`), и среди подходящих нет доступной подписки. Иначе причина
«платный API только на ступенях 3–4 лестницы (D-17)» или «платный API не нужен: доступна подписка».
Остальные проверки D-17 (известная цена, недельный лимит) делает сам исполнитель перед каждым вызовом.

В `tasks.ts` подготовка локальной оболочки (`prepareLocal`) не запускается, если готов подходящий
`free`-исполнитель: он и есть замена закрытой подписке.

### 2.4 `OpenCodeExecutor` (`opencode_cli`)

Источник проверен по официальному репозиторию `anomalyco/opencode` (ветка `dev`, пакет
`packages/cli`, `"name": "@opencode/cli"`) и документации opencode.ai (20.11.2026):

- запуск: `opencode run --standalone --format json --model <provider/model> --title <id> --archived`,
  сообщение передаётся через stdin (без аргумента `run` читает stdin целиком, это снимает предел длины
  командной строки Windows); каталог работы — текущий (`process.env.PWD ?? process.cwd()`), поэтому
  процесс получает `cwd` и `PWD` рабочей папки; `--standalone` даёт частный сервер на запуск без фонового
  сервиса;
- вывод `--format json`: строки JSON `{type, timestamp, sessionID, ...}` — `text` (`part.text`), `tool_use`
  (`part.tool`, `part.state.status/input/output|error`), `step_finish` (`part.tokens`, `part.cost`), `retry`
  (`error`), `error` (`error.message`); при ошибке код выхода 1;
- права: конфиг из переменной `OPENCODE_CONFIG_CONTENT`, массив `permissions` правил
  `{action, resource, effect}`, последнее совпавшее правило побеждает; запрос `ask` в `run` без `--auto`
  отклоняется автоматически, `--auto` не передаётся;
- бесплатные модели провайдера `opencode` работают без входа (ключ `public`), если не задан
  `OPENCODE_DISABLE_FREE_MODELS`.

Права из контракта (`openCodePermissions(task)`), по образцу `claudeAllowedTools`:
сначала `{"action":"*","resource":"*","effect":"deny"}`; затем `read`, `glob`, `grep` — `allow` (кроме
`*.env`, `*.env.*`); `edit` — `allow`, если `fileWrite !== false`; `shell`: `workspace` — `allow *`,
`tests` (по умолчанию) — шаблоны тестовых команд как у Claude (`node *`, `pnpm vitest *`, `pytest *`,
`git status *`, …) и команды проверок контракта, `none` — ничего; `webfetch`, `websearch` — только при
`permissions.network === true`. `external_directory`, `subagent`, `execute`, `browser`, `question`,
`skill` остаются под запретом первого правила.

Профиль: `kinds: code_edit, code_review, analysis, text`; `editsFiles: true`; `shell: true`;
`maxContextTokens: 128_000`; `quality: "normal"`; `costTier: "free"` (для модели без суффикса `-free`
— `"paid"` не допускается: такой модели исполнитель не берёт, см. ниже); `order: 3`; `web: true`;
`permissionBase: ["codex_cli","claude_code"]`.

`probe`: путь к CLI (`AGENT_OPS_OPENCODE_BIN`; иначе `%APPDATA%\npm\node_modules\@opencode\cli\bin\opencode.cjs`,
запускается через `node`, без оболочки `cmd`; иначе `~/.opencode/bin/opencode(.exe)`), затем
`opencode --version`. Нет CLI — `installed:false` и в `detail` точная команда установки
`npm install -g @opencode/cli@latest`. Вход: бесплатная модель `opencode/*-free` — `authenticated: true`
(вход не нужен), с `OPENCODE_DISABLE_FREE_MODELS` — `false`; модель не из бесплатного списка — исполнитель
отказывает в `probe` (`authenticated:false`, «только бесплатные модели OpenCode»), потому что расход
OpenCode Zen не проходит через `ProviderSpendService`.

Исход: успех — текст последних `text`, `usage` из суммы `step_finish.tokens`; `tool_use` пишутся в журнал
попытки (`onToolCall`). Ошибки: `429|rate limit|too many requests` → `rate_limited`;
`quota|limit reached|insufficient|credits` → `quota_exhausted`; `model unavailable|not found|unknown model`
→ `model_unavailable`; отмена → `cancelled`; таймаут → `timeout`; иначе `process`. Если shell не выдан
(`permissions.shell === "none"`), исход помечается `externalEffects: "none"`: файловые инструменты ограничены
рабочей папкой (внешние каталоги запрещены), веб-инструменты только читают.

### 2.5 `ApiAgentExecutor` (`api_free`, `api_paid`)

Один класс, два экземпляра. Модели — из того же отбора, что у рецензентов D-18/D-20
(`listApiReviewerModels`: живой каталог, семантический выбор, без скрытых владельцем, без подписок и
локальных, известные семейства, без ролевых и мелких моделей, платные — только со свежей ценой и
положительным остатком недельного лимита). `api_free` берёт только `free`, `api_paid` — только `paid`.
Список кэшируется на 10 минут.

Уточнение после живой проверки 20.11.2026: отбор рецензентов не вернул ни одной бесплатной модели — его 80 выборов
уходили на отбрасывание платных по одной, а прайс (`textPriceFromList`) считал нулевую цену отсутствием цены. Поэтому
`api_free` получает список из `listFreeApiModels`: все текстовые маршруты каталога, чья цена в свежем прайсе
провайдера равна нулю (`textPrice(..., { allowFree: true })`), без скрытых владельцем, без ролевых моделей, моделей
меньше 30B и мета-маршрутизаторов (`openrouter/free`, `openrouter/auto`); известные семейства первыми, затем больший
контекст. Неизвестное семейство исполнителю разрешено (в отличие от рецензентов): результат проверяет Приёмщик. Если
бесплатная модель отвечает 429 или отказом политики, исполнитель в той же попытке берёт следующую бесплатную модель
(платные не перебираются: каждая стоит денег). Для оценки платного вызова нулевая цена
по-прежнему не цена.

Инструментальный цикл — протокол Бужи (`apps/server/src/buzha/executor.ts`): модель возвращает JSON
`{"actions":[{"tool","arguments"}],"done","summary"}`, доверенный код исполняет только перечисленные
инструменты и возвращает наблюдения следующим ходом. Инструменты (`workspace-tools.ts`), все внутри
рабочей папки (путь через `realpath`, отказ при выходе за неё, отказ для `.git` и `*.env`):

- `list {path?}`, `read {path, offset?, limit?}` (до 400 строк), `search {pattern, path?}` (до 100 совпадений);
- `write {path, content}`, `replace {path, old, new}` — только при `fileWrite !== false`;
- `run_check {index}` — одна из команд-проверок контракта (`checks[index].type === "command"`, аргументы
  из контракта, `shell: false`, таймаут контракта), только когда `permissions.shell !== "none"`.

Произвольной оболочки и сети нет (`web: false`), поэтому `externalEffects: "none"` честен всегда.
Профиль: `kinds: code_edit, analysis, text`; `editsFiles: true`; `shell: false`; `maxContextTokens` —
контекст выбранной модели (до 128 000); `quality: "normal"` у `api_free`, `"high"` у `api_paid`;
`costTier` — `free`/`paid`; `order: 4`; `gatewayManaged: true` (каждый модельный вызов пишется в журнал
попытки); `permissionBase: ["codex_cli","claude_code"]`.

Деньги (`api_paid`): перед каждым модельным ходом цена хода считается `estimateTextCostUsd` по свежему
прайсу (промпт + 4000 выходных токенов), `ProviderSpendService.reserve(provider, usd)`; отказ — исход
`model_unavailable` с причиной (ожидание денег или цены, не приговор модели); после ответа `settle(spent,
costUsd)` или `released` при ошибке без ответа; исключение после отправки — `spent` по оценке. Неизвестная
цена — вызова нет. Перед первым ходом исполнитель сверяет ступень: `task.ladder.rung ∈ {council, top}`,
иначе отказ без вызова. `TaskResult.cost.providerCost` — сумма списанного.

Ограничения цикла: не больше `min(maxTurns, 30)` ходов; наблюдения обрезаются так, чтобы промпт
помещался в контекст модели (старые наблюдения сокращаются первыми). Ответ не JSON — наблюдение-ошибка и
следующий ход. Итог `done:true` — `ok:true` с `summary`; Приёмщик проверяет результат как обычно.

### 2.6 Регистрация

`agent-ops/index.ts`: три новых адаптера после подписок; `api_free`/`api_paid` получают `textRunner`
(Model Gateway) и `providerSpend`. Каталог (`agent_capabilities`) показывает их автоматически: он строится
по адаптерам и их `probe`.

## 3. Почему не проще

- Только OpenCode — не хватит: CLI ещё не установлена на компьютере владельца, а бесплатность временная.
  API-исполнитель работает на том, что уже есть в каталоге.
- Отдать API-модели существующему `local_route` нельзя: он не правит файлы и привязан к локальному runtime.
- Jabberwock держит локальные модели и собственный маршрутный движок; добавлять туда облачный выбор —
  смешивать слои. Протокол Бужи уже проверен на живых задачах и не требует нативного function calling.

## 4. Отказы и восстановление

- CLI пропала или вышла с ошибкой — `process`; ошибка входа — `auth` (журнал квот ставит паузу).
- 429 у OpenCode или API — `rate_limited`, журнал квот откладывает исполнителя; задача ждёт или берёт
  другого.
- Отмена задачи — сигнал `AbortSignal` убивает процесс OpenCode (`taskkill /T` по PID на Windows) или
  прерывает вызов Gateway.
- Сбой сервера во время цикла — попытка восстанавливается штатно; повтор безопасен, потому что внешних
  действий нет.

## 5. Безопасность и права

Права из контракта сужают инструменты (как у Codex/Claude). Секреты: `*.env` закрыты для чтения у обоих
исполнителей; токены задачи (`SNARKROUTE_AGENT_TOKEN`) передаются OpenCode в окружении так же, как Codex.
Бесплатные модели OpenCode с политикой обучения на данных: исполнитель по умолчанию берёт только
`deepseek-v4.1-flash-free` (провайдер с нулевым хранением, по странице OpenCode Zen); другую бесплатную
модель владелец задаёт `AGENT_OPS_OPENCODE_MODEL`.

## 6. План реализации и тесты

Файлы: `agent-ops/executors.ts` (типы, `executorPermitted`, `OpenCodeExecutor`, `openCodePermissions`,
разбор JSON), `services/opencode-cli.ts` (поиск, запуск, разбор), `agent-ops/api-executor.ts`,
`agent-ops/workspace-tools.ts`, `agent-ops/router.ts`, `agent-ops/quota-ledger.ts`, `agent-ops/types.ts`,
`agent-ops/tasks.ts` (prepareLocal, cost), `agent-ops/catalog.ts`, `agent-ops/index.ts`.

Тесты (vitest рядом с кодом):

- `opencode-executor.test.ts`: права для `shell: none/tests/workspace`, `network`, `fileWrite:false`;
  разбор JSON-строк (текст, инструменты, токены, 429 → `rate_limited`); `externalEffects:"none"` без shell;
  `probe` без CLI даёт команду установки; модель без `-free` отклоняется.
- `api-executor.test.ts`: цикл читает и меняет файл, `done` → успех; выход за рабочую папку отклонён;
  `run_check` без shell отклонён; `api_paid` вне ступеней 3–4 не вызывает модель; отказ резерва — без
  вызова; успех — `settle(spent)`; неизвестная цена — без вызова.
- `cloud-routing.test.ts`: подписка открыта → подписка первая; подписка закрыта → `api_free`/`opencode_cli`
  раньше `local_route`; `requirements.web` → `api_free` не подходит, `opencode_cli` подходит;
  `quality:"high"` → бесплатные не подходят; `paid` подходит только на `top` без доступной подписки;
  политика без `codex_cli/claude_code` не разрешает облачные исполнители.
- `tsc --noEmit -p apps/server/tsconfig.json` чистый.
