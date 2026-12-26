<#
.SYNOPSIS
  Очистка стенда StableGen по разделу «Очистка» плана проверки (задача t-20261226-7a0c39c9).

.DESCRIPTION
  Гасит процессы стенда, сверяет точные пути и удаляет ТОЛЬКО папку стенда. Рабочие установки
  (Blender в C:\Program Files, Stable Diffusion в I:\AI\stable-diffusion, общие веса в
  I:\AI\models, приложения в Y:\Приложения) не трогаются ни при каких ключах.

  По умолчанию — сухой прогон: печатает, что будет удалено, и сколько места освободится.
  Удаление выполняется только с -Confirm.

  Архив доказательств (-KeepEvidence, включён по умолчанию) выносится из стенда до удаления:
  метрики, логи, prompt.json, ревизии и лицензионная ведомость. Закрытые исходные данные в архив
  не попадают: из стенда забираются только evidence и logs.

.NOTES
  Запускать в pwsh 7 (UTF-8): Windows PowerShell 5.1 читает .ps1 как cp1251 и ломается на кириллице.

.EXAMPLE
  pwsh -File cleanup-stand.ps1
  pwsh -File cleanup-stand.ps1 -Confirm -ArchiveTo 'Y:\Процесс\SnarkRoute\reports\stablegen-trial-2026-12-26\evidence'
#>
[CmdletBinding()]
param(
  [string] $Root        = 'I:\AI\trials\stablegen',
  [string] $ArchiveTo   = '',
  [switch] $KeepEvidence = $true,
  [switch] $Confirm
)

$ErrorActionPreference = 'Stop'
$dry = -not $Confirm

$protected = @(
  'C:\Program Files\Blender Foundation',
  'I:\AI\stable-diffusion',
  'I:\AI\models',
  'I:\AI\hf_cache',
  'Y:\Приложения',
  'Y:\Процесс'
)

function Step([string] $t) { Write-Host ''; Write-Host "== $t" -ForegroundColor Cyan }
function Act([string] $what, [scriptblock] $body) {
  if ($dry) { Write-Host "  [сухой прогон] $what" -ForegroundColor DarkGray; return }
  Write-Host "  $what" -ForegroundColor Gray
  & $body
}

Step 'Сверка пути'
$full = [IO.Path]::GetFullPath($Root)
if (-not (Test-Path $full)) { Write-Host "  Папки стенда нет: $full — очищать нечего."; return }
foreach ($p in $protected) {
  if ($full.TrimEnd('\').ToLower() -eq $p.TrimEnd('\').ToLower() -or $p.ToLower().StartsWith($full.TrimEnd('\').ToLower() + '\')) {
    throw "Отказ: путь стенда $full охватывает защищённый каталог $p."
  }
}
if ($full -notmatch '(?i)\\trials\\') { throw "Отказ: $full не похож на папку испытания (ожидается ...\trials\...)." }
$sizeGb = [math]::Round((Get-ChildItem $full -Recurse -File -ErrorAction SilentlyContinue |
  Measure-Object -Property Length -Sum).Sum / 1GB, 2)
Write-Host "  Стенд: $full ($sizeGb ГБ)"

Step 'Процессы стенда'
# Гасим только то, что запущено из папки стенда: чужие Blender, ComfyUI и node не трогаем.
$ours = Get-CimInstance Win32_Process |
  Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains($full.ToLower()) }
if (-not $ours) { Write-Host '  Процессов из папки стенда не найдено.' }
foreach ($p in $ours) {
  Write-Host "  PID $($p.ProcessId): $($p.Name)"
  Act "остановить PID $($p.ProcessId)" { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
}

Step 'Открытые порты стенда'
foreach ($port in 8188, 8189) {
  $listen = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
  if ($listen) { Write-Warning "Порт $port ещё слушает PID $($listen.OwningProcess) — проверить вручную." }
  else { Write-Host "  Порт $port свободен" }
}

Step 'Архив доказательств'
if ($KeepEvidence -and $ArchiveTo) {
  foreach ($sub in 'evidence', 'logs') {
    $src = Join-Path $full $sub
    if (Test-Path $src) {
      Act "скопировать $src -> $ArchiveTo\$sub" {
        New-Item -ItemType Directory -Force -Path (Join-Path $ArchiveTo $sub) | Out-Null
        Copy-Item -Path (Join-Path $src '*') -Destination (Join-Path $ArchiveTo $sub) -Recurse -Force
      }
    }
  }
} else {
  Write-Host '  -ArchiveTo не задан: метрики и логи останутся только в стенде (и исчезнут вместе с ним).'
}

Step 'Удаление стенда'
Write-Host '  Записей в service-endpoints.json и в Model Gateway испытание не создавало — отзывать нечего.'
Write-Host '  Временных токенов не выдавалось; прокси работал только на 127.0.0.1 без авторизации.'
Act "удалить $full ($sizeGb ГБ)" { Remove-Item -LiteralPath $full -Recurse -Force }

Step 'Итог'
if ($dry) { Write-Host '  Ничего не удалено: сухой прогон. Удаление: cleanup-stand.ps1 -Confirm' -ForegroundColor Yellow }
else { Write-Host "  Стенд удалён, освобождено ~$sizeGb ГБ." -ForegroundColor Green }
Write-Host '  Проверить вручную: отдельный профиль Blender удалён вместе со стендом, рабочий профиль не менялся.'
