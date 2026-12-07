# Unlimited-SVG

Мастерская → Инструменты → Unlimited-SVG (`/unlimited-svg`). Локальный преобразователь растровых изображений в SVG; Baidu, лицензия MIT, ревизия `b639846504cd82058351bd2db65da17c4a848b6c`.

- Приложение и веса: `Y:/Приложения/Unlimited-SVG`; изолированное Python-окружение WSL Ubuntu-24.04: `/home/serge/.local/share/unlimited-svg/venv`.
- Сервер: `apps/server/src/services/unlimited-svg-workshop.ts`; owner-only POST `/api/system/apps/unlimited-svg/generate`, локальный GET `/api/system/apps/unlimited-svg/status`. Одноразовый CLI через `withLocalRuntimeLease`, без отдельного порта, облака или ComfyUI. Видеопамять освобождается по завершении процесса. Оценки резерва: 10 GiB VRAM, 8 GiB RAM (до измерения реального пика).
- PNG/JPEG/WebP до 10 MiB; исходник сохраняется в отдельной папке задания; модель работает offline. Температура 0–0.8, лимит 128–30000 токенов. SVG валидируется на наличие векторных примитивов, отсутствующие внешние ссылки/скрипты/растровые элементы; неполный SVG отклоняется. Предпросмотр через Blob URL в img, не inline HTML. Результат в `workspace/<UUID>/output.svg`.
- 03.12.2026: зависимости установлены, CUDA BF16 подтверждена на RTX 3080 Laptop. Self-test XML-валидации, TypeScript сервера и лаунчера, production build прошли. Реальная генерация отдельно проверяется, до неё статус `verified` остаётся false.
