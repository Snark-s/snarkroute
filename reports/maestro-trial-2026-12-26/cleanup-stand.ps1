<#
.SYNOPSIS
  Очистка стенда Maestro по разделу «Очистка» плана проверки.

.DESCRIPTION
  Штатно останавливает Maestro, показывает, что именно будет удалено, и удаляет ТОЛЬКО корень
  стенда — после явного подтверждения. Доказательства (evidence\) по умолчанию сохраняются:
  они и есть результат испытания.

  Общие данные системы не трогаются: кэши Hugging Face, torch, pip и npm стенда с самого начала
  лежат внутри -Root, поэтому удалять что-либо в профиле пользователя не нужно и не разрешено.

.EXAMPLE
  powershell -File cleanup-stand.ps1 -Root I:\AI\trials\maestro            # только показать
  powershell -File cleanup-stand.ps1 -Root I:\AI\trials\maestro -Confirm   # удалить
#>
[CmdletBinding()]
param(
  [string] $Root = 'I:\AI\trials\maestro',
  [string] $KeepTo = 'I:\AI\trials\maestro-evidence',
  [int]    $Port = 7871,
  [switch] $DropEvidence,
  [switch] $Confirm
)

$ErrorActionPreference = 'Stop'
$dry = -not $Confirm

Write-Host '== Остановка Maestro' -ForegroundColor Cyan
$pidFile = Join-Path $Root 'server.pid'
if (Test-Path $pidFile) {
  $serverPid = (Get-Content $pidFile | Select-Object -First 1).Trim()
  $proc = Get-Process -Id $serverPid -ErrorAction SilentlyContinue
  if ($proc) {
    if ($dry) { Write-Host "  [показ] остановить процесс $serverPid ($($proc.ProcessName))" -ForegroundColor DarkGray }
    else { Stop-Process -Id $serverPid; Start-Sleep -Seconds 5 }
  } else { Write-Host "  Процесс $serverPid уже не работает." }
}

Write-Host '== Проверка, что порт стенда свободен и фоновых процессов не осталось' -ForegroundColor Cyan
$busy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($busy) { Write-Warning "Порт $Port всё ещё слушают процессы: $($busy.OwningProcess -join ', ') — разберись до удаления." }
else { Write-Host "  Порт $Port свободен." }
# llama-server поднимается отдельным процессом внутри стенда; он не должен пережить очистку.
Get-Process -Name 'llama-server' -ErrorAction SilentlyContinue | ForEach-Object {
  if ($dry) { Write-Host "  [показ] остановить llama-server $($_.Id)" -ForegroundColor DarkGray } else { Stop-Process -Id $_.Id }
}

Write-Host '== Автозапуск' -ForegroundColor Cyan
# Стенд ставился без автозапуска; проверяем, что его и правда нет.
$tasks = Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -match 'maestro|pinokio' }
if ($tasks) { Write-Warning "Найдены задачи планировщика: $($tasks.TaskName -join ', ') — удали их вручную." }
else { Write-Host '  Задач автозапуска Maestro нет.' }

Write-Host '== Что будет удалено' -ForegroundColor Cyan
if (-not (Test-Path $Root)) { Write-Host "  $Root не существует — удалять нечего."; return }
$items = Get-ChildItem -Path $Root -Force
foreach ($item in $items) {
  $size = if ($item.PSIsContainer) {
    (Get-ChildItem -Path $item.FullName -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
  } else { $item.Length }
  '{0,10:N2} ГБ  {1}' -f (($size / 1GB)), $item.Name | Write-Host
}

Write-Host '== Доказательства' -ForegroundColor Cyan
$evidence = Join-Path $Root 'evidence'
if ((Test-Path $evidence) -and -not $DropEvidence) {
  if ($dry) { Write-Host "  [показ] скопировать $evidence → $KeepTo" -ForegroundColor DarkGray }
  else {
    New-Item -ItemType Directory -Force -Path $KeepTo | Out-Null
    Copy-Item -Path (Join-Path $evidence '*') -Destination $KeepTo -Recurse -Force
    Write-Host "  Сохранено: $KeepTo"
  }
}

Write-Host '== Удаление корня стенда' -ForegroundColor Cyan
if ($dry) {
  Write-Host "  [показ] удалить $Root целиком. Повтори с -Confirm, когда проверишь список выше." -ForegroundColor Yellow
} else {
  # Симлинков и junction внутри стенда не создавалось (ловушка паспорта про junction на общий
  # node_modules относится к папкам задач, но проверяем всё равно).
  $links = Get-ChildItem -Path $Root -Recurse -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.LinkType -in @('Junction', 'SymbolicLink') }
  if ($links) { throw "Внутри стенда есть ссылки ($($links.FullName -join '; ')): сними их по одной, иначе удаление пройдёт насквозь." }
  Remove-Item -Path $Root -Recurse -Force
  Write-Host "  Удалено: $Root" -ForegroundColor Green
}

Write-Host ''
Write-Host 'Напоминание: модели, голоса, LoRA и результаты испытания не переносить в коммерческий проект' -ForegroundColor Yellow
Write-Host 'до отдельной проверки прав — лицензия Maestro/WanGP разрешает только некоммерческое использование ПО.' -ForegroundColor Yellow
