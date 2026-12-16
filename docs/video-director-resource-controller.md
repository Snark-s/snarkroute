# AI-режиссёр и ресурсный контролёр

Статус: прототип доменного слоя, не готовый production workflow.

Реализация находится в `packages/video-director`. Она использует существующий каталог моделей и semantic model selection через переданные `ModelCapabilities`; второго реестра, платёжного маршрута или очереди не создаёт.

## Контракт

`video-director.plan.v1` требует русский язык интерфейса, brief, deliverable с aspect/fps/duration/projection/mapping, continuity bible, стабильные `shot-*` IDs, точные inclusive frame ranges, camera/lens/trajectory, action, lighting, style, reference roles, start/end constraints, negative и quality checks. `validateTimeline` возвращает типизированные gap/overlap/invalid-range и не скрывает их.

Компилятор добавляет только параметры, подтверждённые capability-профилем. Неподтверждённые start/end frame, camera control, reference, tail и refine попадают в `unsupported`; неизвестная цена — warning и блокировка ресурсным контролёром.

## Ресурсы и безопасность

`ResourceController` делает идемпотентный reservation, проверяет суммарные credits/wall-time/VRAM/RAM и поддерживает release/consume. Неизвестная цена и высокая uncertainty блокируются (`RESOURCE_BLOCKED_UNKNOWN_COST`), превышение — `RESOURCE_BLOCKED_LIMIT`. Это чистый атомарный in-memory примитив для подключения к существующему ledger/resource admission; он не запускает провайдеры и не обещает экономию.

## Ограничения и следующие чекпоинты

- Адаптер H3 уже проверяет фактические ограничения FL2VA/Ref2VA; Tela в checkout не обнаружен и остаётся `unverified`.
- Blender/FFmpeg/VLM/QC UI пока не подключены к этому пакету. Их нужно добавлять через существующие `blender-workflows`, `video-upscale`, catalog/gateway и Studio components, отдельными принятыми этапами.
- Нет автоматических скачиваний, Higgsfield, ComfyUI или `runtime/custom_nodes`; нет платных запусков.
- Длинные сцены, previz, first/last frame fallback, stitching и VLM reject reasons остаются невыполненными.

## Запуск

При установленном workspace окружении: `pnpm --filter @snarkroute/video-director test` и `pnpm --filter @snarkroute/video-director build`. Текущий checkout не содержит `node_modules`, поэтому эти команды пока не прошли (`vitest`/`tsc` не найдены). Фикстура: `examples/video-director/bal-flowers.plan.json`.
