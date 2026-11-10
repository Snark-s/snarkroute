# Бужа: Gmail API вместо браузера

Почтовый канал `buzha.studio@gmail.com` теперь использует **Gmail API**, а не Chrome Profile 13.

## Подключение один раз

1. В Google Cloud Console создай или выбери проект, включи **Gmail API** и настрой OAuth consent screen. Для непроверенного приложения добавь `buzha.studio@gmail.com` в test users (учти сроки действия тестовых разрешений).
2. Создай OAuth Client ID типа **Desktop app**, скачай клиентский JSON. Не помещай его в репозиторий и не отправляй в чат.
3. На компьютере владельца запусти из `Y:\Процесс\SnarkRoute`:
   ```powershell
   node scripts/connect-buzha-gmail.mjs "C:\путь\к\client_secret_....json"
   ```
4. Открой показанную локальной программой ссылку, войди **именно как** `buzha.studio@gmail.com`, предоставь два разрешения: Gmail Read Only и Gmail Send.
5. Скрипт проверит адрес через `users.me.profile` и создаст локальный файл `Y:\Приложения\Бужа\data\secrets\gmail-oauth.json`. Проверяй права NTFS: доступ только аккаунту запуска SnarkRoute. Скрипт не выводит токены в консоль.
6. Перезапусти SnarkRoute после подключения. В `buzha_status.communications.gmail` должно появиться `available: true`.

## Архитектура

- `mail_inbox` читает последние входящие по настоящим Gmail message IDs; теперь нет зависимости от вкладок, CDP и расширения Chrome
- `mail_thread {threadId}` читает всю цепочку, заголовки и текстовые MIME-части
- `mail_sent {threadId}` независимо читает сообщения с Gmail-ярлыком SENT
- `mail_reply {threadId,text}` отвечает только в существующей цепочке на последнее внешнее письмо: сначала проверяет отправленное, затем использует централизованный журнал effects
- Ошибку или неизвестный результат отправки **никогда не повторять автоматически**. Проверять результат отдельно через API и журнал effects
- Почтовый OAuth не связан с обычным Google Sign-In приложения SnarkRoute и не должен использовать токены другого аккаунта
- При отсутствии OAuth `mail_inbox` сообщает `oauth_not_connected`; переход на браузер **запрещён**

Важно: API-ответ `messages.send` доказывает приём Google, но не доставку адресату. Для внешнего эффекта сохраняется независимая проверка `mail_sent`.

Технический код: `apps/server/src/buzha/gmail-api.ts`. Проверки: `gmail-api.test.ts`, `channel-tools.test.ts`.
