# Страж D-08: метрика Фабрики в Мастерской — постановка

Решение владельца D-08 (`docs/decisions/REGISTRY.md`): «Фабрика ищет и развивает источники дохода. Метрика —
подтверждённая выручка и опубликованные товары». Нужно, чтобы Мастерская (SnarkRoute) сама читала эту метрику у
Фабрики и показывала её владельцу, а тест краснел при нарушении правил подсчёта.

## Источник

Фабрика, локальный HTTP `127.0.0.1`, порт из `service-endpoints.json` через `localServicePort("factory")`
(fallback 4891). `GET /api/metrics` возвращает `{metrics: {key: {value, label, confirmed, source, note}, revenue_by_line: {...}}}`.
Ключи: `confirmed_revenue_usd` (подтверждённые адаптерами продажи), `reported_revenue_usd` (сообщено владельцем,
`confirmed=false`), `accepted_assets` (товары, принятые Adobe Stock, то есть опубликованные). `GET /api/products`
отдаёт товары с полем `state`; опубликованный товар имеет `state: "accepted"`. API: `Y:\Приложения\Factory\docs\API.md`
(читать, не менять).

## Требования

1. Модуль `apps/server/src/services/factory-metric.ts`, функция
   `readFactoryMetric(options?: { fetchImpl?: typeof fetch; baseUrl?: string; now?: () => number }) → Promise<FactoryMetric>`,
   `FactoryMetric = { ok: boolean; confirmedRevenueUsd: number | null; publishedProducts: number | null;
   acceptedProductsInCatalog: number | null; observedAt: string; source: string; problems: string[] }`.
2. Правила подсчёта (страж):
   - выручка — только `confirmed_revenue_usd` с `confirmed=true` и конечным числом `value ≥ 0`; `reported_revenue_usd`
     и любые `confirmed=false` значения выручкой не считаются никогда;
   - отсутствующее, `null`, нечисловое или неподтверждённое значение даёт `null` и запись в `problems`, а не 0;
   - `publishedProducts` — `accepted_assets.value` при `confirmed=true`, иначе `null`; `acceptedProductsInCatalog` —
     число товаров со `state "accepted"` из `/api/products`; при расхождении двух чисел — запись в `problems` с обоими значениями;
   - недоступность Фабрики, таймаут 5 с или не-2xx ответ: `ok=false`, оба числа `null`, причина в `problems`;
     исключение наружу не выбрасывается.
3. Утренняя сводка Секретаря (`SecretaryService.maybeDigest`, `apps/server/src/secretary/service.ts`) получает строку
   «Фабрика (D-08): подтверждённая выручка … USD, опубликовано … товаров» или «Фабрика (D-08): метрика недоступна — <причина>».
   Источник — необязательная зависимость конструктора `factoryMetric?: () => Promise<FactoryMetric>`; в
   `apps/server/src/agent-ops/index.ts` подключить её только когда `options.adapters` не задан, в тестах не подключать.
4. Тест `apps/server/src/services/factory-metric.test.ts` без сети (`fetchImpl`-заглушка) проверяет каждое правило п.2,
   включая: `reported_revenue_usd=100` при `confirmed_revenue_usd=0` даёт 0, а не 100; `value null` даёт `null`;
   расхождение 7 и 5 попадает в `problems`; недоступная Фабрика даёт `ok=false` без исключения. Тест в
   `apps/server/src/secretary/service.test.ts` проверяет строку D-08 в сводке.
5. В `docs/decisions/REGISTRY.md` у D-08 заменить «Страж — этап E» на «Страж: apps/server/src/services/factory-metric.test.ts».

Ограничения: не менять Фабрику и её репозиторий; без новых зависимостей; без платных API; прочие файлы не трогать.
