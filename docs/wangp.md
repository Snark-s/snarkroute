# WanGP — локальное видео по тексту

`wangp_local` — локальный видеопровайдер за существующим Model Gateway. Движок — официальная
установка WanGP 21.33 в `Y:/Приложения/WanGP` (Python 3.11.16, torch 2.10.0+cu130, WGPKernels,
Nunchaku, Flash Attention, llama.cpp CUDA). Новых портов и служб нет: SnarkRoute говорит с WanGP
через его собственный MCP-сервер по stdio, одним дочерним процессом.

```text
клиент → /api/model-gateway/jobs (ai.video.generate, provider wangp_local)
       → route executor → providers/wangp-local.ts → резерв рантайма `wangp`
       → services/wangp-local.ts (MCP stdio) → WanGP → файл .mp4 рядом с другими результатами шлюза
```

ComfyUI не используется. Облака нет. Прямого доступа к видеокарте в обход диспетчера нет:
генерация идёт внутри `withLocalRuntimeLease("wangp", model)`, то есть через общий допуск
GPU/RAM и режим компьютера владельца. Стоимость сохраняется и равна нулю
(`estimatedCost`/`actualCost` = 0, `pricingHint: local-inference-zero-api-cost`), provenance
содержит модель, настройки, время и имя исходного файла WanGP.

## Как запускается движок

`apps/server/scripts/wangp-stdio.py` → `wgp.py --offline --mcp --mcp-transport stdio --mcp-api-version 2.1`, рабочая папка — корень
WanGP, порт не слушается. Дочерний процесс получает урезанное окружение: `HF_HUB_OFFLINE=1`,
без токенов и без переменных чужих движков. `--offline` означает, что отсутствующий вес — это
отказ, а не скачивание. По простою (`WANGP_IDLE_SHUTDOWN_SEC`, по умолчанию 120 с) процесс
завершается и освобождает память; отмена задания шлюзом завершает его сразу.

Своей очереди слой не заводит: очередь одна — у Model Gateway, а одновременность тяжёлой работы
ограничивает диспетчер ресурсов (один резерв `wangp`).

| Переменная | Назначение |
| --- | --- |
| `WANGP_ENABLED=1` | Включает провайдера. Без неё WanGP числится выключенным и не опрашивается. |
| `WANGP_ROOT` | Папка установки, по умолчанию `Y:/Приложения/WanGP`. |
| `WANGP_IDLE_SHUTDOWN_SEC` | Простой до завершения процесса (120). |
| `WANGP_STARTUP_TIMEOUT_SEC` | Ожидание `initialize` (420). |
| `WANGP_CALL_TIMEOUT_SEC` | Обычный вызов инструмента (180). |
| `WANGP_GENERATION_TIMEOUT_SEC` | Одна генерация (3600). |

## Каталог и готовность весов

Список моделей ничего не хардкодит. Он приходит живьём: `wangp_models` (`action: search`,
`filters.main_output = video`, `capabilities: ["text_to_video"]`, предпочтения «быстрее и легче»)
отдаёт модели этой установки, `wangp_validate` на CPU — без отправки, загрузки и скачивания —
сообщает готовность весов (`availability.available`) и сразу отсекает модели, которым нужен
референс («requires exactly one image_refs input»): такие в каталоге текст→видео не показываются,
причина сохраняется в отчёте смоука. Модель без весов видна как `unavailable` с причиной
«веса не скачаны» — для настройки, но не для автоматического выбора.

Результат генерации WanGP называет в своих виртуальных корнях (`@outputs/clip.mp4`). Физический
путь берётся из `save_path` в `wgp_config.json` (файл только читается). Файл вне объявленных
выходных папок — структурная ошибка, а не результат.

## Проверки

```powershell
pnpm --filter @snarkroute/server exec vitest run src/services/wangp-local.test.ts src/providers/wangp-local.test.ts
pnpm --filter @snarkroute/server exec tsx scripts/wangp-smoke.ts                    # контракт MCP, живой каталог, готовность весов
pnpm --filter @snarkroute/server exec tsx scripts/wangp-smoke.ts "бумажный кораблик" # задание в Model Gateway этой рабочей копии
pnpm --filter @snarkroute/server exec tsx scripts/wangp-smoke.ts "бумажный кораблик" t2v_1.3B --http # то же, но в работающий сервер
```

Генерацию смоук не вызывает у раннера напрямую: он отправляет задание в Model Gateway
(`modelGatewayJobService.create` — тот же вызов, что делает маршрут `POST /api/model-gateway/jobs`),
ждёт состояния задания и во время работы снимает пики RAM/VRAM, а готовый файл проверяет `ffprobe`.
Ключ `--http` отправляет задание в уже запущенный сервер; ему нужны и `WANGP_ENABLED=1` в его
окружении, и этот код в том, что он запускает, — иначе шлюз не знает провайдера `wangp_local`
и уводит задание в сетевого исполнителя.

Живая проверка 23.12.2026 (независимо, двумя путями — сырым JSON-RPC по stdio мимо адаптера и самим
адаптером): `initialize` за 10–29 с, WanGP v21.33, MCP-сервер 1.30.0, протокол 2025-03-26, API 2.1,
12 инструментов (`mcp_resource`, `wangp_models`, `wangp_model`, `wangp_templates`,
`wangp_list_gallery`, `wangp_io`, `wangp_toolbox`, `wangp_validate`, `wangp_generate`,
`wangp_postprocess`, `wangp_session`, `wangp_workspace`); живой каталог — 30 моделей текст→видео и
10 отклонено как требующие референс (сырой перебор страниц `wangp_models` даёт 80 строк, слой берёт
первые 40 и проверяет каждую); выходной корень `Y:\Приложения\WanGP\outputs`; весь опрос 10–47 с,
веса не читались, рендера не было. Задание в Model Gateway (`gen_abc1ea44…`, `t2v_1.3B`) дошло до
провайдера `wangp_local` и отказалось через 5,9 с ровно на блокере весов:
«WanGP: Wan2.1 Text2video 1.3B не запускается — веса не скачаны», списаний нет.

## Веса `t2v_1.3B` скачаны (24.12.2026)

По решению владельца набор из таблицы ниже лежит в `Y:/Приложения/WanGP/ckpts` (11,7 ГиБ), размер и SHA-256 каждого файла
сверены. К нему понадобился ещё `Wan2.1_VAE_upscale2x_imageonly_real_v1.safetensors` (0,47 ГиБ, SHA-256 `2413554bbec2…`):
WanGP требует его даже без увеличения, а `wangp_validate` без него ошибочно отвечает «готова». Прежние «SHA-256» в таблице
оказались хешами хранилища Xet, исправлены по заголовкам Hugging Face.

Первая живая генерация 24.12.2026: задание `gen_861630be…` через Model Gateway отдельным процессом (не через работающий
сервер), 25 кадров 480×272, 16 кадров/с, H.264, 102 с, пик памяти видеокарты всей системы 5,1 ГБ, стоимость ноль.
Перед этим первая генерация зависала навсегда: `scipy` загружает DLL, пока MCP-сервер читает тот же стандартный ввод.
Поэтому WanGP запускается через `apps/server/scripts/wangp-stdio.py`: он уводит канал команд со стандартного ввода.

## Чего не хватало до 24.12.2026

В установке нет ни одного файла весов: папки `ckpts` нет, `checkpoints_paths` —
`["ckpts", "."]`, перебор корня установки (кроме `env_venv`) не находит ни одного
`*.safetensors/ckpt/gguf/bin/pth` — 0 файлов весов; `models/` и `loras/` содержат только код
WanGP и пустые каталоги. Поэтому `wangp_validate` отвечает `availability.status = missing` для
всех моделей (проверено и адаптером, и сырым JSON-RPC на `t2v_1.3B`, `hunyuan_1_5_480_t2v`,
`vace_1.3B`, `k6_lite_distill`), и живой смоук честно упирается в блокер, а не выдаёт за
генерацию ответ каталога.

Минимальный набор для самой лёгкой модели `t2v_1.3B` (Wan2.1 Text2video 1.3B, 480×272, до 97
кадров при 16 кадрах/с), по объявлению самой WanGP — репозиторий
`https://huggingface.co/DeepBeepMeep/Wan2.1` (зеркало, на карточке лицензия не объявлена;
первоисточник `Wan-AI/Wan2.1-T2V-1.3B` — Apache-2.0; решение о лицензии за владельцем).
Имена файлов, папки и репозиторий сверены локально по самой установке
(`defaults/t2v_1.3B.json` объявляет трансформер, `models/wan/*.py` — текстовый энкодер `umt5-xxl`,
`Wan2.1_VAE.safetensors` и токенизатор `xlm-roberta-large`). Размеры и SHA-256 ниже — из листинга
репозитория (сеть), локально их сверить нечем, пока файлов нет:

| Файл | Размер | SHA-256 |
| --- | --- | --- |
| `wan2.1_text2video_1.3B_mbf16.safetensors` | 2,68 ГиБ | `572aa1e665d968710edf68022a61501d3141e257c61540660cd473bedf45a023` |
| `umt5-xxl/models_t5_umt5-xxl-enc-quanto_int8.safetensors` | 6,27 ГиБ | `5e4961851c78838931990549810ed51c9036081b2ad80bf464c4e2603c5f922c` |
| `Wan2.1_VAE.safetensors` | 0,47 ГиБ | `3ce0c02b9470532e7f63f3e2f8e83b0681fdeaa432e969c412482d2b3b78267b` |
| `xlm-roberta-large/models_clip_open-clip-xlm-roberta-large-vit-huge-14-bf16.safetensors` | 2,22 ГиБ | `742b68fe1cade9e54863aee12aed5390a994269957bd0638799b141cbc236ad8` |

Итого ≈ 11,6 ГиБ плюс мелкие файлы токенизаторов (`special_tokens_map.json`, `spiece.model`,
`tokenizer.json`, `tokenizer_config.json`, `sentencepiece.bpe.model`). Полный набор WanGP для
этой модели, включая `models_t5_umt5-xxl-enc-bf16.safetensors` (10,58 ГиБ) и
`Wan2.1_VAE_upscale2x_imageonly_real_v1.safetensors` (0,47 ГиБ), — 22,70 ГиБ.

Скачивание — отдельное решение владельца и отдельный явный шаг (правило 6
[подключения новой сущности](CONNECTING-NEW-ENTITY.md)): это внешний эффект на десятки
гигабайт. Сам SnarkRoute ничего не скачивает: провайдер работает только `--offline`.
После появления весов готовность подтверждается тем же `scripts/wangp-smoke.ts`, и только
после живой генерации имеет смысл ставить `WANGP_ENABLED=1` в `.env` сервера.
