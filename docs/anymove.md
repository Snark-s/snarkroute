# AnyMove — анимация 3D-персонажей

Локальная интеграция [patch-gg/anymove](https://github.com/patch-gg/anymove), Apache-2.0 (кроме LoRA на MiniMax H3,
у которой лицензия MiniMax H3). Репозиторий: `Y:/Приложения/AnyMove`; изолированное окружение Python 3.11
(`.venv`, `uv`), общий Blender 5.2.2 (`C:/Program Files/Blender Foundation/Blender 5.2/blender.exe`). Мастерская →
Инструменты → AnyMove, `/anymove`; `tools:anymove`, `anymove_status`, `anymove_build_rig`, `anymove_solve`,
`anymove_apply`; HTTP `/api/system/apps/anymove/{status,build-rig,solve,apply,artifact/:job/:file}`.

## Что реально работает (рабочий минимум)

Весь рабочий минимум — CPU, без сети и без GPU:

- **`anymove_status`** — установлен ли Python/Blender, готовы ли Python-зависимости (`torch`, `numpy` в `.venv`),
  список существ в `assets/` с их стадией (мэш/подготовлен/риг/обученный reader) и доступные встроенные примеры
  клипов (`examples/<creature>_<move>/det.npz`).
- **`anymove_build_rig`** — `blender/prep_mesh.py` + `blender/build_rig.py` по существующему
  `assets/<creature>/model.glb` и `rig.json`: масштаб, положение на земле, арматура, автоматические веса, покраска
  конечностей. Пишет `assets/<creature>/prep/static.blend` и `assets/<creature>/rigged/{rigged.blend,rig_info.json}`.
  Ничего не скачивает; требует, чтобы мэш уже лежал на диске.
- **`anymove_solve`** — `python -m mocap.solve det.npz rig_info.json motion.json`: подгоняет риг под суставы,
  уже прочитанные с видео (встроенный пример `dragon_roar`, который несёт сам репозиторий, без Blender и без
  скачиваний), прямой кинематикой в torch на CPU. ~90 с для примера дракона. Возвращает job, число кадров, костей
  и метрику согласия левой/правой половины (`sync`).
- **`anymove_apply`** — `blender/apply_motion.py --glb`: ставит решённое движение на риг ключевыми кадрами и
  экспортирует `animation.glb` (плюс `joints.json`). Требует готовый `rigged.blend` у существа (см. `anymove_build_rig`).
  Исходный BLEND не изменяется.

Изоляция и проверки путей — как у SnarkSculpt/WVY: id существа только `[a-z][a-z0-9_-]{0,31}`, id задания —
собственный UUID-формат (`solve-<uuid>`), артефакты отдаются только из `workspace/<job>/...` с проверкой
символических ссылок и подмены пути, один запуск разом через общий диспетчер ресурсов (`class: "light"`, CPU).
`anymove_apply` принимает только job, начинающийся с `solve-`.

## Что НЕ подключено в этой версии (и почему)

- **Генерация нового видеоклипа** (двухкамерный AI-клип от текстового промпта) — требует либо `fal.ai` (прямой
  платный вызов, запрещён правилами проекта), либо арендованный GPU для MiniMax H3 (`docs/minimax-h3.md`:
  официальный рецепт — модифицированный RTX 4090 48 ГБ в облаке) — решение о деньгах, которое принимает владелец,
  не агент. Ничего не подменяет это локальной заглушкой.
- **Чтение суставов с нового клипа** (`mocap.detect`, «capture») — подключено для обученного reader конкретного
  существа. Поддерживаются mp4/mov/webm/avi/mkv; при codec/decode отказе сервис создаёт рядом с capture job
  новый `input-ffmpeg.mp4` через FFmpeg и повторяет detect, не изменяя исходник.
- **Обучение reader** (`blender/render_dataset.py` + `mocap/train.py`, DINOv2 fine-tune) — по словам владельца,
  должно идти только через явный резерв GPU общего диспетчера (`agent_resource_acquire`), не через аренду. В этой
  версии не подключено: до резервирования GPU и отдельной проверки на локальной карте это осталось бы
  непроверяемым обещанием.
- **Подготовка/риг собственной модели владельца** использует тот же `anymove_build_rig`, но нужен сам мэш
  (`assets/<creature>/model.glb`) на диске; загрузка владельцем или другим согласованным каналом, не автоматическое
  скачивание при старте.

## Установка (не дублировать)

Зависимости ставит владелец/ChatGPT через SnarkBridge (`.venv` создан через `uv`, Python 3.11 изолирован в
`Y:/Приложения/AnyMove/python`). Эта интеграция не запускает `pip`/`uv install` сама — `anymove_status` только
проверяет, стоят ли `torch` и `numpy` в `.venv/Lib/site-packages`, и возвращает `pythonDepsReady: false`, если нет.
Скачивание примерных мэшей/reader/клипов (`tools/fetch_examples.sh`, с SHA-256 в `tools/examples.txt`) — отдельное
явное действие, не выполняется автоматически; `examples/dragon_roar/det.npz` уже входит в репозиторий и не требует
скачивания.

## Подключённый контур 09.12.2026

`anymove_reference` рендерит двухракурсный `runs/<creature>/ref/ref.png`; `anymove_train` создаёт bounded dataset и запускает `mocap.train` только после общего GPU lease/admission; `anymove_capture` принимает абсолютный путь внутри AnyMove, запускает `mocap.detect`, пишет `det.npz`, `overlay.mp4` и `metrics.json`, после чего `anymove_solve` принимает `captureJob`. Результаты и reference отдаются через проверенные job/path guards. Видеогенерация остаётся только через существующий Model Gateway после проверки реального image-to-video провайдера; прямой fal и платный smoke не используются.

Проверенный входной capture-артефакт: `Y:/Приложения/AnyMove/workspace/smoke-capture/dragon-mjpeg.avi` (OpenCV opened/first_frame true, 124 кадров, 24 fps, 1344x768). Полный rig → capture → solve → apply smoke выполняется после штатного admission; без итогового GLB успех не объявляется.

## Границы

Не нативный Sculpt Mode и не полная 3D-реконструкция по кадру — метод triangulates по двум ортографическим видам
одного синтетического кадра (см. upstream README: «восемь ног не ходят», «полёт крыльев не садится», скольжение
стопы 1–2 см, животное не умеет ложиться). Не заявлять работающими capture/train/видеогенерацию, пока они не
подключены по-настоящему.

## Обновление 13.12.2026: локальная генерация

В исходниках: адаптер `tela_local` / `minimax-h3-fl2va-int4` в существующем Model Gateway, генерация 124 кадров 1344×768 по двухракурсному референсу и шаблону `tools/make_prompt.py`. Tela выбирается по реальному разрешённому профилю SnarkBridge (0.5.8 с AI-профилем и ASCII staging; 0.5.19 пока не допущена к тяжёлым запускам). Платный fallback запрещён. Маршруты owner-only: POST `/api/system/apps/anymove/generate-video`, GET `/api/system/apps/anymove/video/:job`, POST `/api/system/apps/anymove/video/:job/cancel`. Интерфейс последовательно выполняет генерацию, capture, solve, apply. Требуются готовый риг, reader, reference и допуск ресурсов. Если вкладка закрыта, серверная видеозадача может продолжаться, последующие стадии автоматически не стартуют до нового запуска со стороны интерфейса.

Проверено напрямую на CPU: 124-кадровый GLB из штатного det.npz и 12-кадровый GLB из реального видео с новым capture; артефакты `Y:/Приложения/AnyMove/workspace/standalone-dragon-20261213/{reference-solve,live-capture-solve}/animation.glb`. Скелет дракона и проверенный локальный DINOv2 config опубликованы в рабочих путях сервиса. Фронтенд и TypeScript-сборка прошли. Сквозная генерация нового ролика Tela ещё не подтверждена; новый API требует штатного перезапуска сервера.
