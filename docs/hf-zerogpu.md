# Hugging Face ZeroGPU (анонимные бесплатные Spaces) — SnarkRoute

Состояние: **адаптер подготовлен в ветке `build/2026-11-24-hf-zerogpu`**, не вводить в боевой SnarkRoute без тестирования и безопасного переноса с учётом параллельных изменений.

## Что подключено

Один поставщик `hf_zerogpu` использует текущий Model Gateway, очередь медиа-заданий и каталог моделей. Нет отдельного порта, нового оркестратора, cron, самостоятельной системы биллинга.

- `pi-h3`: автор `Lakonik/pi-H3`, text-to-video (и явный первый кадр в Model Gateway). 2 или 4 шага, DWD, Seed, длительность 5–15 секунд, ограничение мегапикселей.
- `flow-dppo-flux2`: `hugging-apps/flow-dppo-flux2`, text-to-image, Gradio 6.x, WebP output.

Проверены как доступные в публичном каталоге HF, но реальная доступность GPU и квота определяется при запуске. Другие два Space найдены, но **пока не включены в Model Gateway**: `hf-applications/background-removal` и `bbqhan/SeedVR2-3B-Image-Upscale`. Их API потребует собственного картирования image/edit/upscale input/output и отдельных проверок.

## Как запустить

После корректного включения ветки в основное дерево SnarkRoute и рестарта его обычного сервиса:

1. Из агента через MCP вызвать `hf_zerogpu_status` (без GPU вычислений).
2. Вызвать `hf_zerogpu_generate` с `{ "model": "pi-h3", "prompt": "slow camera move through a glowing garden", "steps": 2 }` или с `{ "model": "flow-dppo-flux2", "prompt": "an Art Nouveau beetle ornament" }`.
3. Ответ содержит **реальный ID общего Model Gateway** `gen_...`. Читать `hf_zerogpu_job` или `GET /api/model-gateway/jobs/{id}`, скачивать через `GET /api/model-gateway/jobs/{id}/result`.

Непосредственный вызов существующего `POST /api/model-gateway/jobs` (не создавать новый endpoint):
```json
{
  "capability": "video.generate",
  "nodeType": "ai.video.generate",
  "outputMediaType": "video",
  "modelId": "hf_zerogpu:pi-h3",
  "providerModelId": "pi-h3",
  "provider": "hf_zerogpu",
  "prompt": "Slow dolly shot across a fantasy city at dawn",
  "parameters": { "seed": 48321, "steps": 2, "duration": 5, "megapixels": 0.42 },
  "hostType": "api",
  "idempotencyKey": "some-unique-id"
}
```
Для изображения: `capability=image.generate`, `nodeType=ai.image.generate`, `outputMediaType=image`, `modelId=hf_zerogpu:flow-dppo-flux2`, `providerModelId=flow-dppo-flux2`.

## Квоты, финансы и честный статус

ZeroGPU доступен бесплатно, пока у Space есть свободная квота. Квота **общая для всех ZeroGPU Spaces**, а не персональная для каждого сайта. Документация HF на дату интеграции указывает: анонимно 2 GPU-минуты в 24-часовом окне, Free-аккаунт 5, PRO 40, коэффициент xlarge 2. Отсчёт следующего окна начинается с первой GPU-операции. Дополнительный guest `runs limit` тоже возможен, API не всегда сообщает точный сброс.

**По умолчанию запускаем строго анонимно**: не читаем `HF_TOKEN`, не передаём Authorization, не расходуем деньги, не переключаемся на платный API при ошибке. Любой ответ с quota/429 активирует общий временный 1-часовой *cooldown* на обращения к этому провайдеру в текущем процессе. Это НЕ обещание, что реальная квота восстановится через час: сервер покажет, что готов повторно проверить её, но сброс аккаунта/guest может быть позже. Не обходить ограничения ротацией IP/аккаунтов/провайдеров.

## Безопасность

- Два строго заданных Space/хоста, нельзя указывать произвольные URL. Gradio output скачивается только с того же allowlisted host по `/gradio_api/file=`.
- Запрещены HTTP redirects, произвольные протоколы, странные пути и подмена endpoint.
- Лимит выходного файла 60 MiB, входного изображения 12 MiB, контроль основных MIME/signature и расширений. Не отправлять локальные файлы без явного параметра `inputs`.
- Все задания идут через обычный Model Gateway, сохраняются с ID и доступны для отмены в стандартном API.
- Результат из Gradio скачивается и сохраняется локально: временные ссылки HF не являются долгосрочным хранилищем.
- Первый реальный GPU вызов после внедрения проводить вручную в рамках общего guest-лимита. Модульные тесты мокируют HTTP и не расходуют квоту.

## Ограничения

Это не аренда универсального GPU и не способ исполнять произвольный код на HF. У каждого Space свои схемы, модели, лицензии и ограничения. Реальная проверка безопасности требует прогонов через выделенный тестовый SnarkRoute; только после этого перенос в main. Перед выпуском на прод сверять конфигурацию `/config` и доступность конкретных Spaces.

Ссылки: https://huggingface.co/docs/hub/main/spaces-zerogpu , https://huggingface.co/spaces/Lakonik/pi-H3 , https://huggingface.co/spaces/hugging-apps/flow-dppo-flux2 .
