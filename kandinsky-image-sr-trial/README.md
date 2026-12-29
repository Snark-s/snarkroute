# Kandinsky ImageSR — изолированное испытание (этап 1)

Подготовка выполнена без установки, скачивания кода/весов, запуска Python-инференса и
изменения SnarkRoute/ComfyUI. Каталог ниже — только план стенда и оценки до разрешения.

## Границы

- Стенд создаётся в отдельной папке, переданной параметром `-Root`; рекомендуемый путь —
  `D:\\SnarkRouteTrials\\kandinsky-image-sr\\<task-id>` или другой каталог вне checkout.
- Скрипт не выполняет установку без явного `-PermitInstall`; этот этап не запускал ни
  `-PermitInstall`, ни скачивание.
- ComfyUI не трогается. Проверка ноды будет пропущена, если владелец отдельно не укажет
  изолированный тестовый ComfyUI.
- Тестовые изображения и эталон Local Upscale должны быть предоставлены владельцем;
  скрипт не читает рабочие ассеты автоматически.

## Запуск после разрешения

```powershell
.kandinsky-image-sr-trial.ps1 -Action install `
  -Root 'D:\\SnarkRouteTrials\\kandinsky-image-sr\\t-20261227-79cf8bd5' `
  -TorchIndexUrl 'https://download.pytorch.org/whl/cu124' `
  -ModelId '<точный HF model id из README/release>' `
  -PermitInstall

.kandinsky-image-sr-trial.ps1 -Action run `
  -Root 'D:\\SnarkRouteTrials\\kandinsky-image-sr\\t-20261227-79cf8bd5' `
  -InputDir 'D:\\SnarkRouteTrials\\inputs' `
  -ModelId '<тот же HF model id>'

.kandinsky-image-sr-trial.ps1 -Action clean `
  -Root 'D:\\SnarkRouteTrials\\kandinsky-image-sr\\t-20261227-79cf8bd5' `
  -PermitClean
```

`<точный HF model id>` намеренно не зашит: исследование подтверждает семейство весов,
но не подтверждает конкретный репозиторий/лицензию каждого варианта. Перед запуском
нужно сверить README релиза, карточку HF, license и размер именно выбранного варианта.

Проверки этапа 2: GPU/BF16, x1 и x4 на каждом входе, точный размер PNG, пик VRAM из
`nvidia-smi`, время, stdout/stderr и SHA-256. Сравнение с Local Upscale выполняется
по копиям тех же входов и сохраняется рядом с результатами; в продуктивный сервис
ничего не регистрируется.

