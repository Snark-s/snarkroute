# Запуск Project Publisher из Мастерской

Плитка Project Publisher и верхняя кнопка ▶ используют общий контроллер
`apps/launcher/src/projectPublisherStore.ts`: единый опрос, состояние операции,
ошибка и защита от повторного запуска. POST start/stop/restart передаёт
`x-snarkroute-owner-session` через прежний `ownerHeaders()`; `requireOwner()`
в launcher-control не изменён. Браузер открывается после подтверждённого
`running && healthy` из control API, который проверяет Publisher `/health`.
При заблокированном всплывающем окне выполняется переход в текущей вкладке.
Ошибка запроса сохраняется при последующих успешных опросах и видна в плитке
и возле верхней кнопки; следующая операция сбрасывает её.

## Проверено 09.11.2026

- Настоящий POST `127.0.0.1:5176/project-publisher/start` без сессии вернул
  **401 Unauthorized**, JSON `{"ok":false,"error":"Owner authorization required"}`.
  Исходное состояние Publisher: `running:false`, `/health` — ECONNREFUSED.
- 22 focused-теста frontend (клиент, общий контроллер, плитка/верхняя кнопка,
  существующий restartClient); 18 Node-тестов lifecycle и HTTP-авторизации.
  HTTP-тест использует настоящий requireOwner и изолированное разрешение
  идентичности: аноним/неверная сессия 401, агент 403, владелец 200,
  ошибка Python передаётся как HTTP 409. Это изолированный тест, не живая
  авторизация владельца в браузере.
- TypeScript launcher и production Vite build прошли. Работающий preview
  на 5172 отдаёт новые файлы dist без остановки других служб.
- Настоящий Python smoke выполнен 23:07:16–23:07:20 МСК тем же
  `createProjectPublisherControl`: stopped → запуск → `/health` **200**,
  `status:ok` → `/` **200**, заголовок `New project · Project Publisher`.
  После проверки остановлен только собственный дочерний процесс теста.
  Свежая часть `apps/server/data/logs/project-publisher.log`, начиная с байта
  658975, содержит `Application startup complete` и не содержит ошибок Python.
  Полная квитанция: `artifacts/project-publisher-fix/runtime-smoke.json`.
  Старые asyncio `ConnectionResetError` при разрывах соединений есть в истории
  журнала; в свежем запуске они не повторились.

## Оставшаяся живая проверка

**UI E2E не подтверждён.** Штатный `/owner-login` ответил 202 `opened:true`
и открыл Chrome с Мастерской. Две попытки управления этой вкладкой (включая
независимого исполнителя) остановлены CUA: инструмент не смог надёжно
определить текущий URL Windows Chrome. Нажатия ▶ не было. SnarkBridge
остановлен владельцем, его `.owner-stopped.json` сохранён. Ограничения и
авторизация не обходились.

Для закрытия испытания при доступном браузерном управлении: исходный Publisher
остановлен → нажать верхнюю ▶ → подтвердить POST с owner session, `/health` 200
и автоматически открывшийся UI. Затем проверить тот же сценарий плиткой.
Python smoke и тесты компонентов не заменяют этот сценарий.
