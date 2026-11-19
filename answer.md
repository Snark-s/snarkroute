# Шаг: найден реальный транспорт ChatGPT и подтверждено отсутствие транспорта Claude для «золотой кнопки»

## Что сделано

Вместо повтора пятикратно провалившегося способа (grep по `Y:\Процесс\SnarkRoute` и vitest/tsc
в рабочем дереве — см. 5 причин отказа выше, последняя диагностировала структурную стену в
`acceptor.ts`, не нехватку кода) я прочитал **отдельный репозиторий `I:\SnarkBridge`**, который
предыдущие сессии знали по имени, но не открывали — это и есть настоящий «SnarkBridge» из
формулировки цели, отдельный MCP-сервер Desktop Commander на Python, не часть `apps/server`.

Результат, зафиксированный в `docs/WORKSHOP-PREFLIGHT-BUTTON.md` этой ветки (коммит
`83909833`):

1. **ChatGPT уже подключён к SnarkBridge.** `I:\SnarkBridge\README.md:1-9` — персональный плагин
   поверх OpenAI Secure MCP Tunnel. `I:\SnarkBridge\bridge-config.json:116-170` — клиент `chatgpt`
   имеет корень `snarkroute → Y:\Процесс\SnarkRoute` с `read, write, execute`, `access_level: 3`
   c `level3_via_tunnel: true`, разрешённые исполняемые файлы `python, powershell, cmd, git`.
   `I:\SnarkBridge\bridge_runtime.py:569-587` — генерический `process_start(executable, args,
   cwd_root)` без shell-раскрытия: ChatGPT может запустить `powershell -Command "node
   scripts/workshop-preflight.mjs \"<запрос>\""` с `cwd_root:"snarkroute"`, и получить настоящий
   `node.exe` как дочерний процесс. Это и есть обработчик «золотой кнопки» для ChatGPT — не UI,
   а конкретный вызов существующего MCP-инструмента `process_start` с этими аргументами через уже
   рабочий плагин. **Живого запуска из настоящего чата ChatGPT не делал** — это описано ниже как
   поручение.
2. **У Claude нет транспорта к SnarkBridge вообще.** `I:\SnarkBridge\docs\CONNECT_CLAUDE.md:94-102`
   прямым текстом: публичный HTTPS-адрес не создан, OAuth не реализован (сервер намеренно отдаёт
   404 на OAuth-метаданные), «No live tunnel or Claude connection was tested during this run»,
   «The owner must choose and provision the public edge and auth design before a Claude connector
   can be safely enabled». Это не технический долг кода `SnarkRoute` — закрыть изменением файлов в
   этом рабочем дереве нельзя, нужен выбор и, вероятно, инфраструктура владельца.

Это меняет диагноз задачи: пункт 1 критерия («найти реальный код золотой кнопки») для ChatGPT
закрыт (путь и права процитированы из первоисточника), а для Claude закрыт быть не может —
дело не в отсутствующем коде, а в отсутствующем коннекторе на стороне владельца.

## Чем подтверждено

- Прямое чтение файлов: `I:\SnarkBridge\README.md`, `I:\SnarkBridge\docs\CONNECT_CLAUDE.md`,
  `I:\SnarkBridge\bridge-config.json`, `I:\SnarkBridge\bridge_runtime.py` (строки процитированы
  выше и в `docs/WORKSHOP-PREFLIGHT-BUTTON.md`).
- `git -C <worktree> log --oneline -1` → `83909833 docs: locate the golden button's real ChatGPT
  transport and confirm Claude's is missing`, единственный изменённый файл —
  `docs/WORKSHOP-PREFLIGHT-BUTTON.md` (только в ветке задачи `agent/t-20261119-5be0a250`, не в
  общем чекауте — проверено `git status --short` в обоих местах до и после правки).
- `pnpm exec tsc --noEmit -p apps/server/tsconfig.json` → чисто (документная правка, кода не
  трогал).
- Код `apps/server/src/mcp/agent-ops-tools.ts` и его тесты (из прошлых сессий, не менял) уже
  реально вызывают `workshop_preflight` через официальный MCP SDK in-process, включая
  `PREFLIGHT_UNAVAILABLE`-ветку при принудительном сбое каталога — это покрывает пункты 2/3/5
  критерия технически; не повторял эту работу.

## Что осталось (вне возможностей исполнителя кода)

1. Эмпирический запуск из настоящей сессии ChatGPT (поручение Буже/владельцу ниже).
2. Решение владельца о транспорте Claude — без него пункт «подтверждено в обоих чатах» структурно
   недостижим.

## Поручение Буже

Если у Бужи есть доступ к тому диалогу ChatGPT, где подключён личный плагин SnarkBridge (аккаунт
владельца, не её собственный): попросить вызвать через этот плагин `process_start` с
`executable:"powershell"`, `args:["-NoProfile","-Command","node
scripts/workshop-preflight.mjs \"тестовый запрос про возможности Мастерской\""]`,
`cwd_root:"snarkroute"`, дождаться вывода и прочитать `status` в JSON (`PREFLIGHT_OK` или
`PREFLIGHT_UNAVAILABLE`), сохранить полный транскрипт/скриншот как независимое доказательство для
следующего шага цели. Если у неё нет доступа к этому диалогу — это нужно сделать владельцу лично;
без этого шага пункт 4 критерия («экспериментально подтверждено в чате ChatGPT») не может быть
закрыт никаким исполнителем кода.

НУЖЕН ВЛАДЕЛЕЦ: owner_decision: Транспорт Claude к SnarkBridge физически отсутствует (нет публичного HTTPS-адреса, нет OAuth у I:\SnarkBridge — подтверждено файлом I:\SnarkBridge\docs\CONNECT_CLAUDE.md), и это не чинится кодом SnarkRoute. Вариант А — развернуть публичный HTTPS-край (обратный прокси/сертификат/хостинг) и реализовать OAuth 2.0 (protected-resource, authorization-server, token, refresh, DCR) для I:\SnarkBridge, чтобы в Claude.ai сделать настоящий custom connector; это реальная инфраструктурная работа, вероятно платная (домен/хостинг) и небыстрая, но закрывает цель буквально как она сформулирована — «через SnarkBridge» для обоих. Вариант Б — считать «Claude» в этой цели локальным Claude Desktop/Claude Code (как эта самая сессия), который уже достаёт workshop_preflight напрямую через собственный MCP-сервер SnarkRoute (apps/server), минуя I:\SnarkBridge; это технически работает уже сейчас без доплат, но это смена буквы цели («через SnarkBridge» → «через MCP SnarkRoute для Claude, через SnarkBridge для ChatGPT»), и нужно явное согласие, что это и есть «единый вход». Вариант В — отложить Claude-часть цели до появления инфраструктуры (вариант А), пока считать критерий выполненным только для ChatGPT и явно пометить цель как частично закрытую, без дополнительных трат и решений прямо сейчас. Рекомендация: вариант Б как самый быстрый и бесплатный путь получить реальный «единый вход» уже сегодня (ChatGPT через SnarkBridge, Claude через собственный MCP SnarkRoute), с вариантом А как долгосрочной целью, если буква «через SnarkBridge для обоих» обязательна.

## Следующий шаг

После ответа владельца на вопрос выше: либо (Б) настроить и экспериментально проверить, что
Claude Desktop/Code видит `workshop_preflight` через собственный MCP SnarkRoute в новом разговоре
(технически уже готово — нужен только живой тест с транскриптом), либо (А) поставить отдельную
задачу на инфраструктуру SnarkBridge (публичный HTTPS + OAuth) как самостоятельный шаг с бюджетом
и явными техническими критериями (не tsc-only, а `tool`/`http`-проверки, как рекомендовано
`t-20261117-026506fe`). Параллельно — поручение Буже выше для живого теста ChatGPT-пути.
