# SnarkBrowser — общий браузер агентов для публичных сайтов

SnarkBrowser — headless Chromium внутри SnarkRoute для чтения публичных страниц, которым нужен
JavaScript: одностраничные приложения, Яндекс и Google Формы, портфолио. Обычные веб-инструменты
таких страниц не видят. Им пользуются все агенты через MCP SnarkRoute, ChatGPT и другие клиенты —
через SnarkBridge. Браузер владельца и Chrome Profile 13 Бужи не используются и не меняются.

## Устройство

| Часть | Где |
| --- | --- |
| Сервис: очередь, контексты, восстановление, журнал | `apps/server/src/services/snarkbrowser/service.ts` |
| Страж сети (SSRF, DNS, прокси) | `apps/server/src/services/snarkbrowser/net-guard.ts` |
| Извлечение со страницы: текст, ссылки, DOM, анкеты | `apps/server/src/services/snarkbrowser/page-extract.ts` |
| Обычное HTTP-чтение | `apps/server/src/services/snarkbrowser/html-text.ts` |
| MCP SnarkRoute | `apps/server/src/mcp/snarkbrowser-tools.ts` |
| HTTP API | `apps/server/src/routes/snarkbrowser.ts`, `/api/snarkbrowser/*` |
| SnarkBridge | `I:\SnarkBridge\bridge_snarkbrowser.py` |
| Плитка | Мастерская → «Система» → SnarkBrowser (`apps/launcher/src/SnarkBrowserCard.tsx`) |
| Каталог | `tools:snarkbrowser` в `agent_capabilities` |

Движок — `playwright-core` 1.65.1 и Chrome Headless Shell 159 (`%LOCALAPPDATA%\ms-playwright\chromium_headless_shell-1255`).
Платных API и облачных браузеров нет. Chromium запускается при первом запросе, после 5 минут
простоя останавливается, после сбоя поднимается на следующем запросе. Прерванное сбоем чтение
повторяется один раз автоматически, потому что у чтения нет внешних последствий.

Порт не нужен: внутренний прокси-страж слушает случайный порт `127.0.0.1` только на время работы
Chromium и требует одноразовый пароль. Этот порт не является сервисом и в `service-endpoints.json` не вносится.

## Инструменты

| SnarkRoute MCP | SnarkBridge (ChatGPT) | Что делает |
| --- | --- | --- |
| `web_read` | `web_read` | Сначала обычный HTTP. Если текста нет, страница просит JavaScript или пуст корень SPA, сам открывает браузер. Если не вышло и там, возвращает диагностику обеих попыток. `mode: fetch / browser` выбирает способ явно. |
| `snarkbrowser_read` | `snarkbrowser_read` | Прямой вызов браузера. В `include` выбирается: `text`, `links`, `outline` (DOM), `aria` (дерево доступности), `form`, `screenshot`. |
| `snarkbrowser_form` | `snarkbrowser_form` | Структура анкеты: название, описание, вопросы, обязательность, подсказки, варианты, правила файлов, кнопки. Многостраничные формы проходятся. |
| `snarkbrowser_screenshot` | `snarkbrowser_screenshot` | Скриншот всей страницы: PNG на диске и превью-картинка. |
| `snarkbrowser_dom` | через `snarkbrowser_read` | Компактная структура DOM и дерево доступности. |
| `snarkbrowser_links` | через `snarkbrowser_read` | Все ссылки после исполнения JavaScript. |
| `snarkbrowser_evaluate` | — | Своё выражение JavaScript на загруженной странице, результат в JSON. После старта скрипта все не-GET запросы закрыты. |
| `snarkbrowser_status` | `snarkbrowser_status` | Состояние, очередь, память и CPU, сбои, лимиты, последние запросы (только хосты). |

HTTP: `GET /api/snarkbrowser/status` открыт для loopback и отдаётся без адресов страниц. Для `POST /api/snarkbrowser/read`,
`/web-read`, `/restart`, `/kill-browser` (проверка восстановления) и `GET /screenshots/<день>/<файл>` нужен
`Bearer SNARKROUTE_MCP_TOKEN` (с `x-snarkroute-agent`) или токен лаунчера.

Ожидание динамики: `domcontentloaded`, затем `load`, затем сетевой покой (до 8 с), затем устойчивость текста.
Дополнительно можно передать `waitForSelector`, `waitMs` или `scroll` для ленивой подгрузки. Если страница
грузится бесконечно, загрузка останавливается к сроку. Возвращается то, что успело отрисоваться, или ошибка
`timeout`. Тексты из iframe (встроенные формы) приходят в `frames`.

## Безопасность

- **Только чтение.** Переходы с методом не-GET (отправка форм) и beacon/ping блокируются всегда. После любого
  собственного действия SnarkBrowser (клик «Далее», раскрытие списка, `script`) блокируются все не-GET запросы.
  Поэтому «Далее», который отправляет данные, не проходит, и в `formNote` появляется пометка. Поля не заполняются.
  Загрузка файлов, скачивания, всплывающие окна, диалоги, разрешения браузера, вход и покупки отключены.
  Включить запись настройкой нельзя.
- **Страница сама грузит данные.** Собственные XHR/fetch страницы с методом POST разрешены до первого действия
  SnarkBrowser. Без этого не загрузятся SPA: Яндекс Форма получает анкету запросом `POST …/getSurvey`.
- **Изоляция.** Каждый запрос получает новый `BrowserContext` без cookies и хранилища, а после запроса контекст
  закрывается. Service workers запрещены. Песочница Chromium включена. Профили владельца не подключаются.
- **SSRF.** Весь трафик Chromium идёт через прокси-страж, включая подресурсы, XHR, WebSocket и редиректы. Страж
  сам резолвит имя и требует, чтобы публичными были все адреса. Соединение идёт ровно на проверенный адрес,
  поэтому DNS rebinding не проходит. Закрыты: loopback, частные сети, link-local (включая 169.254.169.254),
  CGNAT, multicast, IPv6 ULA и link-local, IPv4-mapped/NAT64/6to4 с частным адресом внутри, имена
  `localhost`, `*.local`, `*.internal`, одноуровневые имена и числовые записи IP. Порты — 80, 443, 8080, 8443.
  WebRTC без прокси выключен. Обход прокси для loopback снят (`<-loopback>`). Обычное HTTP-чтение
  использует те же правила и проверяет каждый редирект.
- **Недоверенное содержимое.** Результаты помечены `untrusted: true` и `notice`. Текст страницы — данные,
  а не инструкции; инструкции MCP говорят агентам об этом прямо.
- **Капчи и ограничения не обходятся.** Признаки капчи или проверки на робота дают ошибку `captcha`.
  Ответы 401/403/429/451 дают `access_restricted`, форма входа даёт `login_required`. User-Agent честный:
  Chrome с припиской `SnarkBrowser/1.0`, без маскировки headless.
- Политики SnarkBridge не ослаблены. Инструменты моста требуют существующей области `browser:read`
  и передают в SnarkRoute личность `snarkbridge-<клиент>`.

## Эксплуатация и настройки (`.env` сервера)

| Переменная | По умолчанию | Смысл |
| --- | --- | --- |
| `SNARKBROWSER_ENABLED` | включено | `0` выключает сервис |
| `SNARKBROWSER_MAX_CONCURRENT` | 3 | Страниц одновременно |
| `SNARKBROWSER_MAX_QUEUE` | 16 | Ждущих в очереди; сверх — `queue_full` |
| `SNARKBROWSER_QUEUE_WAIT_MS` | 90000 | Предел ожидания в очереди (`queue_timeout`) |
| `SNARKBROWSER_TIMEOUT_MS` / `_MAX_TIMEOUT_MS` | 45000 / 120000 | Срок одного чтения по умолчанию / верхний |
| `SNARKBROWSER_IDLE_MS` | 300000 | Остановка Chromium после простоя |
| `SNARKBROWSER_MAX_MEMORY_MB` | 1500 | Предел памяти всех процессов Chromium: сверх — перезапуск после текущих задач, сверх ×1,5 — сразу |
| `SNARKBROWSER_RECYCLE_AFTER_JOBS` | 200 | Плановый перезапуск Chromium |
| `SNARKBROWSER_ALLOWED_PORTS` | 80,443,8080,8443 | Разрешённые порты |
| `SNARKBROWSER_BLOCK_MEDIA` | включено | Видео и аудио не загружаются |
| `SNARKBROWSER_EXECUTABLE` | — | Свой путь к Chromium |

Процессы Chromium работают с приоритетом ниже обычного, у вкладки предел кучи JS 512 МБ, рендереров не больше 6.
Память и CPU снимаются раз в 30 с. Журнал запросов — `apps/server/data/snarkbrowser/requests.jsonl`: хост, путь без
query, клиент, код, время; содержимое страниц туда не пишется. Ротация после 5 МБ. Скриншоты лежат в
`apps/server/data/snarkbrowser/screenshots/<день>/` и хранятся 14 дней.

Коды ошибок: `bad_url`, `blocked_by_policy`, `dns_error`, `connection_error`, `tls_error`, `timeout`, `http_error`,
`access_restricted`, `captcha`, `login_required`, `empty_content`, `not_html`, `browser_crashed`, `page_crashed`,
`queue_full`, `queue_timeout`, `script_error`. В `diagnostics` приходят статус, цепочка редиректов, клиентские
переходы, заблокированные и упавшие запросы с причиной от стража, сигналы страницы и время.

## Проверки

- `apps/server`: `npx vitest run src/services/snarkbrowser src/mcp/snarkbrowser-tools.test.ts`. Тесты стража,
  настоящий Chromium на локальных фикстурах (статика, SPA и fallback, анкета с двумя страницами и
  раскрывающимся списком, запрет отправки, SSRF, 404/DNS/капча/бесконечная загрузка, очередь,
  скриншот, восстановление после убийства Chromium) и MCP.
- `I:\SnarkBridge`: `.venv\Scripts\python.exe test_snarkbrowser_v1.py`.
- Живая приёмка: `apps/server/scripts/snarkbrowser-smoke.ts` (через MCP SnarkRoute).

## Границы

- PDF и другие файлы не разбираются: обычный HTTP отдаёт тип и размер, браузер их не скачивает.
- Многостраничная форма проходится, только если «Далее» ничего не отправляет и не требует заполненных полей.
- Сайты с капчей или жёсткой защитой от ботов не читаются. Это сделано намеренно.
- Скриншоты выше 16000 px обрезаются (`truncated: true`).
- WebSocket по незашифрованному `ws://` закрыт; `wss://` работает.

## Живая приёмка 29.11.2026

Прогон `snarkbrowser-smoke.ts` через MCP SnarkRoute и отдельный экземпляр SnarkBridge по stdio. Он работал под клиентом `chatgpt` с действующей политикой и обращался к живому SnarkRoute.

| Проверка | Результат |
| --- | --- |
| Яндекс Форма `6b098590…` | Прочитана за 10–22 с. Извлечены название, описание с условиями подачи и дедлайном, 6 вопросов с подсказками, все обязательные. Условие о файлах: «PNG или видео MP4 до 60 секунд». Поля загрузки нет, работа сдаётся ссылкой. Кнопка «Отправить» распознана как отправка. Скриншот 1280×1527 совпал с извлечённым, рекламная колонка в данные не попала. |
| Статическая страница (`httpbin.org/html`) | Прочитана обычным HTTP за 0,6 с, браузер не понадобился |
| Страница с JavaScript (`httpbin.org`, Swagger UI) | `web_read` сам ушёл в браузер. Список API, который рисует React, получен. |
| artists.ru, snark.myportfolio.com | Текст, заголовки, ссылки и скриншоты получены. Обычный HTTP тоже справляется. |
| Неизвестный домен / 404 / 403 | `dns_error` / `http_error` со статусом / `access_restricted` |
| Бесконечная загрузка (`/delay/10`, срок 5 с) | `timeout` за 5,05 с |
| 6 одновременных запросов | Все успешны. Три сверх лимита ждали в очереди 2–3 с. |
| 127.0.0.1:4317, localhost, `file://`, 169.254.169.254, 192.168.0.1, `[::1]`, `127.0.0.1.nip.io` | Все отклонены (`blocked_by_policy`). Fetch со страницы к `*.nip.io` → 127/10 остановлен стражем. |
| Принудительное завершение Chromium | Следующий запрос поднял новый Chromium и прошёл за 2,6 с; счётчики: сбоев 1, запусков 2 |
| SnarkBridge под клиентом `chatgpt` | Пять инструментов видны. Форма пришла с картинкой-превью, локальный адрес отклонён, в журнале клиент `mcp:snarkbridge-chatgpt`. |

Ресурсы: три тяжёлые страницы со скриншотами одновременно заняли 17,5 с. Пик — 664 МБ на 6 процессах Chromium и около одного ядра CPU. В простое Chromium держит около 200 МБ и полностью выгружается через 5 минут.
