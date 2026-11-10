# Продолжение и повторение

Открывайте существующие `.tsrct` для дальнейших правок. Они остаются основным источником; `Filmstrip.png` и MP4 — производные. Скрипты запускаются из `Y:\Процесс\SnarkRoute`.

## Готовое окружение

```powershell
$work = 'Y:/Процесс/SnarkRoute/research/mirage-tesseract-2026-11-09'
$env:LOCALAPPDATA = "$work/runtime-data"
$env:TEMP = "$work/runtime-data/tmp"
$env:TMP = "$work/runtime-data/tmp"
$cli = "$work/tool/bin/tsrct.cmd"
& $cli --version
& $cli telemetry status
& $cli project check --project "$work/projects/A-metamorphosis/A-metamorphosis.tsrct"
```

Не менять глобальные переменные среды. Для тяжёлого запуска сначала получить резерв существующим MCP `agent_resource_acquire`, проверить режим `computer_mode_status`, затем делать heartbeat и освободить резерв через `agent_resource_release`. Эти команды намеренно не заменены новым локальным диспетчером.

## Параметрическая правка без пересоздания

```powershell
python "$work/scripts/edit_flowers.py" --speed 0.85 --direction -0.5 0 1 --count 300 `
  --note 'Замедли на 15%, направь бабочек влево и в глубину. Сохрани 300 цветов.'
```

`--note` фиксирует текстовое поручение. Его смысл интерпретирует агент, а не сам `tsrct`. Численные параметры выше соответствуют этой интерпретации. Для числа объектов доступно 0–300; скрытые ресурсы сохраняются. После правки экспортировать видео заново, чтобы оно соответствовало исходнику.

## Рендеры, соответствующие финальным роликам

```powershell
& $cli export --json --project "$work/projects/A-metamorphosis/A-metamorphosis.tsrct" `
  --output "$work/projects/A-metamorphosis/A-metamorphosis.mp4" --resolution 1080p --fps 25
& $cli export --json --project "$work/projects/B-cathedral/B-cathedral.tsrct" `
  --output "$work/projects/B-cathedral/B-cathedral.mp4" --resolution 1080p --fps 25 `
  --renderer path-tracer --samples 128
& $cli export --json --project "$work/projects/C-import/C-import.tsrct" `
  --output "$work/projects/C-import/C-import.mp4" --resolution 1080p --fps 25 `
  --renderer path-tracer --samples 128 --no-denoise
```

Запускать последовательно. В команде Б штатный denoiser скачивает публичные OIDN-веса; повторный новый процесс без сети завершился ошибкой даже после успешного denoised рендера. Для реально проверенного режима без сети добавить `--no-denoise` и получить более шумный вариант. В использует `--no-denoise`, поскольку по независимой оценке выбран второй раунд. Файл весов в `assets/` сохранён для происхождения, но поддерживаемый CLI-параметр для его использования не найден. Импортированной модели может требоваться исполнение вне ограничивающей временные файлы песочницы через штатный механизм разрешений. Не отключать защиту Windows и не менять системные разрешения.

Для проверки нового результата:

```powershell
python "$work/scripts/validate_outputs.py"
python -m unittest discover -s "$work/scripts" -p test_scenes.py
python "$work/scripts/compare_glb.py"
```

## История генерации

`scenes.py A` — исходный массовый авторинг; он специально откажется перезаписывать существующую папку. Результат этой первой версии требовал оптимизации: `optimize_flowers.py` использовал её checkout и создал общие материалы/объединённые стебли. `edit_flowers.py` менял уже готовый проект. `stability.py` проверял действительные сохранения 240 → 300 и восстановление.

Для Б последовательно применялись исходный генератор, исправление типа `sceneLinearColor`, `refine_cathedral.py`, общая деформация из `refine_continuity.py`, исправление адреса камеры `orthographicScale` и финальный запас кадрирования 1700 → 1950. Эти ранние скрипты — сохранённый исследовательский процесс, а не идемпотентный инсталлятор. Не запускать их повторно поверх финального проекта: кристаллы будут добавлены ещё раз либо валидатор отклонит повторные ID. Для продолжения используйте текущий `.tsrct`, checkout/commit и адресные действия.

Для В исходный RobotExpressive находится в `assets/`; отчёт импорта — `.tesseract-work/import-report.json`. В финальном проекте модель повёрнута к камере с `rotationY=0`. Все исходные клипы остаются упакованы.

После первых версий `round2.py` и `round3.py` внесли изменения по независимой критике, сохранив просмотренные исходники в `Versions/round1.json` и `round2.json`. Затем `select_reviewed.py` сохранил третий раунд и восстановил лучшие по панели варианты А/В из второго. Эти скрипты также не запускать повторно поверх готового результата. `round3.py --resume` предназначен только для повторной сборки из сохранённого второго checkpoint при восстановлении исследовательского шага. Финальный `edit_flowers.py` использует motionVersion=2 и сохраняет геометрию. Выбор раундов и точные оценки — `evidence/selected-reviews.json` и `REVIEWS.md`.

Для полного повторения исследовательской последовательности с нуля используйте отдельную копию этой папки и свежие каталоги проектов; не удаляйте или не перезаписывайте доставленные исходники. Для воспроизведения **готового результата** повторная генерация геометрии и загрузка модели не нужны: достаточно `.tsrct` и установленных runtime-библиотек.

## Blender comparator

```powershell
& 'C:/Program Files/Blender Foundation/Blender 5.2/blender.exe' --background --factory-startup `
  --python "$work/scripts/blender_baseline.py"
```

Тоже требует GPU-резерва. Скрипт меняет настройки только отдельного процесса Blender и пишет в `blender-baseline/`; пользовательские настройки не сохраняет.
