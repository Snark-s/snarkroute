<#
.SYNOPSIS
  Прогон плана проверки StableGen на изолированном стенде (этап 2, задача t-20261226-7a0c39c9).

.DESCRIPTION
  Поднимает ComfyUI стенда и прокси, ведёт замеры и проводит шаги 6-12 плана проверки.
  Запускать только после «да» владельца и после install-stand.ps1 -Confirm.

  Перед запуском обязателен резерв GPU у диспетчера задач (agent_resource_acquire) и уважение
  режима компьютера: «Компьютер нужен мне» означает, что тяжёлые шаги не начинаются.

  Сам прокси — единственная точка выхода аддона. Факт отсутствия прямых вызовов worker
  проверяется по сокетам: к порту ComfyUI не должно быть установленных соединений ни от какого
  процесса, кроме прокси (-Stage bypass).

.PARAMETER Stage
  up        поднять ComfyUI и прокси, дождаться готовности
  bypass    проверить, что к ComfyUI никто, кроме прокси, не подключён
  watch     раз в 5 секунд писать VRAM/RAM в evidence\resources.csv (до Ctrl+C)
  job       один прогон задания: -Scene <имя>; время и события пишутся в evidence\runs.csv
  control   контрольный прогон без StableGen (секундомер активного времени оператора)
  views     контрольные ракурсы: рендер 4 дополнительных камер и объективная предразметка
  unreal    экспорт в тестовый проект Unreal и проверка карт
  cancel    сценарий «таймаут, отмена, повтор» с сохранением correlation ID и журнала
  batch     пакет из пяти простых объектов с одним намеренно прерванным заданием
  down      остановить процессы стенда

.NOTES
  Запускать в pwsh 7 (UTF-8): Windows PowerShell 5.1 читает .ps1 как cp1251 и ломается на кириллице.

.EXAMPLE
  pwsh -File run-plan.ps1 -Stage up
  pwsh -File run-plan.ps1 -Stage job -Scene prop
#>
[CmdletBinding()]
param(
  [ValidateSet('up','bypass','watch','job','control','views','unreal','cancel','batch','down')]
  [string] $Stage = 'up',
  [string] $Root       = 'I:\AI\trials\stablegen',
  [string] $Scene      = 'prop',
  [string] $BlenderExe = 'C:\Program Files\Blender Foundation\Blender 5.2\blender.exe',
  [int]    $ComfyPort  = 8188,
  [int]    $ProxyPort  = 8189,
  [int]    $ReadyTimeoutSec = 900
)

$ErrorActionPreference = 'Stop'

$comfy    = Join-Path $Root 'comfy\ComfyUI'
$python   = Join-Path $comfy '.venv\Scripts\python.exe'
$evidence = Join-Path $Root 'evidence'
$logs     = Join-Path $Root 'logs'
$proxy    = Join-Path $PSScriptRoot 'comfy-gateway-proxy.mjs'
$coverage = Join-Path $PSScriptRoot 'check-coverage.py'
$pidFile  = Join-Path $Root 'stand-pids.json'

New-Item -ItemType Directory -Force -Path $evidence, $logs | Out-Null
function Step([string] $t) { Write-Host ''; Write-Host "== $t" -ForegroundColor Cyan }
function Note([string] $t) { Write-Host "  $t" -ForegroundColor Gray }

function Save-Pids($map) { $map | ConvertTo-Json | Set-Content $pidFile -Encoding UTF8 }
function Load-Pids { if (Test-Path $pidFile) { Get-Content $pidFile -Raw | ConvertFrom-Json } else { $null } }

function Wait-Ready([int] $port, [int] $timeoutSec) {
  $deadline = (Get-Date).AddSeconds($timeoutSec)
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/queue" -Method Head -TimeoutSec 3 -UseBasicParsing
      if ($r.StatusCode -eq 200) { return $true }
    } catch { Start-Sleep -Seconds 3 }
  }
  return $false
}

function Sample-Resources([string] $tag) {
  $gpu = (& nvidia-smi --query-gpu=memory.used,memory.total,utilization.gpu --format=csv,noheader,nounits) -split ',\s*'
  $os = Get-CimInstance Win32_OperatingSystem
  $row = [pscustomobject]@{
    at = (Get-Date -Format o); tag = $tag
    vram_used_mib = [int] $gpu[0]; vram_total_mib = [int] $gpu[1]; gpu_util = [int] $gpu[2]
    ram_free_mib = [int] ($os.FreePhysicalMemory / 1024)
  }
  $row | Export-Csv -Path (Join-Path $evidence 'resources.csv') -Append -NoTypeInformation -Encoding UTF8
  return $row
}

switch ($Stage) {

  'up' {
    Step 'ComfyUI стенда (только 127.0.0.1, без автозапуска браузера)'
    if (-not (Test-Path $python)) { throw "Нет окружения ComfyUI: $python. Сначала install-stand.ps1 -Confirm." }
    $comfyLog = Join-Path $logs "comfyui-$(Get-Date -Format yyyyMMdd-HHmmss).log"
    $p = Start-Process -FilePath $python -WorkingDirectory $comfy -PassThru -WindowStyle Hidden `
      -ArgumentList @((Join-Path $comfy 'main.py'), '--listen', '127.0.0.1', '--port', "$ComfyPort", '--disable-auto-launch') `
      -RedirectStandardOutput $comfyLog -RedirectStandardError "$comfyLog.err"
    Note "ComfyUI PID $($p.Id), журнал $comfyLog"
    if (-not (Wait-Ready $ComfyPort $ReadyTimeoutSec)) { throw "ComfyUI не поднялся за $ReadyTimeoutSec с; смотри $comfyLog" }
    Note 'ComfyUI отвечает'

    Step 'Прокси стенда (единственная точка выхода аддона)'
    $proxyLog = Join-Path $logs "proxy-$(Get-Date -Format yyyyMMdd-HHmmss).log"
    $q = Start-Process -FilePath 'node' -PassThru -WindowStyle Hidden `
      -ArgumentList @($proxy, '--upstream', "127.0.0.1:$ComfyPort", '--port', "$ProxyPort", '--evidence', $evidence) `
      -RedirectStandardOutput $proxyLog -RedirectStandardError "$proxyLog.err"
    if (-not (Wait-Ready $ProxyPort 60)) { throw "Прокси не поднялся; смотри $proxyLog" }
    Save-Pids @{ comfyui = $p.Id; proxy = $q.Id; comfyPort = $ComfyPort; proxyPort = $ProxyPort }
    Note "Прокси PID $($q.Id) на 127.0.0.1:$ProxyPort"
    Note "В настройках StableGen: Server Address = 127.0.0.1:$ProxyPort (НЕ $ComfyPort)"
    Sample-Resources 'stand_up' | Format-List
  }

  'bypass' {
    Step 'Прямых вызовов worker нет'
    $pids = Load-Pids
    if (-not $pids) { throw "Нет $pidFile — стенд не поднят." }
    $conns = Get-NetTCPConnection -State Established -LocalPort $ComfyPort -ErrorAction SilentlyContinue
    $foreign = @($conns | Where-Object { $_.OwningProcess -ne $pids.comfyui })
    $fromProxy = @($foreign | Where-Object { $_.OwningProcess -eq $pids.proxy })
    $other = @($foreign | Where-Object { $_.OwningProcess -ne $pids.proxy })
    foreach ($c in $other) {
      $proc = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
      Write-Warning "Мимо прокси: PID $($c.OwningProcess) ($($proc.ProcessName)) -> $ComfyPort"
    }
    [pscustomobject]@{
      at = (Get-Date -Format o); viaProxy = $fromProxy.Count; bypass = $other.Count
      verdict = if ($other.Count -eq 0) { 'ok' } else { 'bypass_detected' }
    } | Export-Csv (Join-Path $evidence 'bypass-check.csv') -Append -NoTypeInformation -Encoding UTF8
    if ($other.Count -gt 0) { throw 'Есть соединения с ComfyUI мимо прокси: критерий приёмки нарушен.' }
    Note 'Единственный клиент ComfyUI — прокси стенда.'
  }

  'watch' {
    Step 'Замер VRAM/RAM раз в 5 секунд (Ctrl+C для остановки)'
    while ($true) { Sample-Resources 'watch' | Out-Null; Start-Sleep -Seconds 5 }
  }

  'job' {
    # Один прогон задания. Шаги StableGen (Add cameras -> Generate textures -> Masked Edit -> Bake ->
    # Export) живут операторами аддона; скрипт сначала пробует headless-путь, и только если Blender
    # вернёт ошибку контекста, прогон повторяется в UI с тем же сценарием и секундомером.
    Step "Задание '$Scene'"
    $sceneFile = Join-Path $Root "scenes\$Scene.blend"
    $driver    = Join-Path $Root "scenes\$Scene.py"
    foreach ($f in @($sceneFile, $driver)) { if (-not (Test-Path $f)) { throw "Нет файла сцены: $f" } }
    $before = Sample-Resources "job_${Scene}_before"
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $jobLog = Join-Path $logs "job-$Scene-$(Get-Date -Format yyyyMMdd-HHmmss).log"
    & $BlenderExe --background $sceneFile --python $driver -- --server "127.0.0.1:$ProxyPort" --out (Join-Path $Root 'out') *>&1 |
      Tee-Object -FilePath $jobLog
    $exit = $LASTEXITCODE
    $sw.Stop()
    $after = Sample-Resources "job_${Scene}_after"
    [pscustomobject]@{
      at = (Get-Date -Format o); scene = $Scene; mode = 'headless'; exit = $exit
      seconds = [math]::Round($sw.Elapsed.TotalSeconds, 1)
      vram_peak_hint_mib = [math]::Max($before.vram_used_mib, $after.vram_used_mib)
      log = $jobLog
      manual_restart = $false   # заполняется вручную, если пришлось перезапускать Blender/ComfyUI
    } | Export-Csv (Join-Path $evidence 'runs.csv') -Append -NoTypeInformation -Encoding UTF8
    if ($exit -ne 0) {
      Write-Warning "headless-прогон не прошёл (код $exit). Повторить в UI: открыть $sceneFile в профиле стенда,"
      Write-Warning 'выполнить те же шаги вручную и записать строку в runs.csv с mode=ui.'
    }
  }

  'control' {
    # Контрольный процесс без StableGen на тех же данных. Инструмент контроля согласуется с
    # владельцем (вопрос этапа 1): по умолчанию — ручная проекция в Blender на уже установленном
    # Stable Diffusion WebUI. Скрипт только ведёт секундомер активного времени и фиксирует паузы.
    Step "Контрольный прогон '$Scene' без StableGen"
    $sw = [Diagnostics.Stopwatch]::StartNew()
    Note 'Enter — пауза/продолжение, "q" + Enter — закончить.'
    $paused = $false
    while ($true) {
      $k = Read-Host
      if ($k -eq 'q') { break }
      $paused = -not $paused
      if ($paused) { $sw.Stop(); Note "пауза на $([math]::Round($sw.Elapsed.TotalMinutes,1)) мин активного времени" }
      else { $sw.Start(); Note 'продолжаю' }
    }
    $sw.Stop()
    [pscustomobject]@{ at = (Get-Date -Format o); scene = $Scene; mode = 'control_manual'
                       active_minutes = [math]::Round($sw.Elapsed.TotalMinutes, 1) } |
      Export-Csv (Join-Path $evidence 'control.csv') -Append -NoTypeInformation -Encoding UTF8
  }

  'views' {
    Step "Контрольные ракурсы '$Scene' (исходные + 4 дополнительные камеры)"
    $viewsDir = Join-Path $evidence "views\$Scene"
    New-Item -ItemType Directory -Force -Path $viewsDir | Out-Null
    & $BlenderExe --background (Join-Path $Root "scenes\$Scene.blend") `
      --python (Join-Path $Root 'scenes\render_controls.py') -- --out $viewsDir
    if ($LASTEXITCODE -ne 0) { throw "Рендер контрольных ракурсов не прошёл (код $LASTEXITCODE)" }
    Note 'Объективная предразметка (экспертную разметку не заменяет)'
    & $python $coverage --views $viewsDir --report (Join-Path $evidence "coverage-$Scene.json")
  }

  'unreal' {
    Step 'Импорт в тестовый проект Unreal'
    Note 'Редактор UE 5.8 — ещё один тяжёлый процесс: держать его и ComfyUI одновременно при 32 ГиБ RAM нельзя.'
    Note 'Порядок: run-plan.ps1 -Stage down, затем импорт в тестовый проект, затем проверка по списку:'
    Note '  масштаб, ориентация, нормали, material slots, карты normal/roughness/metallic без ручной замены файлов.'
    Note "Экспортированные ассеты: $(Join-Path $Root 'out')"
    Note "Результат проверки записать в $(Join-Path $evidence 'unreal-import.md') с кадрами."
  }

  'cancel' {
    Step 'Таймаут, отмена и повтор'
    Note '1) запустить задание, 2) на середине вызвать Cancel в панели StableGen,'
    Note "3) проверить в $(Join-Path $evidence 'gateway-journal.jsonl') запись cancel_requested и correlationId,"
    Note '4) повторить то же задание с тем же seed и убедиться: сцена цела, дублей материалов нет, журнал полный.'
    $journal = Join-Path $evidence 'gateway-journal.jsonl'
    if (Test-Path $journal) {
      Note "Записей в журнале: $((Get-Content $journal | Measure-Object -Line).Lines)"
      Get-Content $journal | Select-String -Pattern '"kind":"(job_submitted|cancel_requested|ws_close|upstream_error)"' |
        Select-Object -Last 20
    }
  }

  'batch' {
    Step 'Пакет из пяти простых объектов'
    Note 'Очередь сцен задаётся Scene Queue в панели StableGen; одно задание прерывается намеренно.'
    Note 'После прогона: сверить число завершённых заданий, восстановление после прерывания и журнал прокси.'
    1..5 | ForEach-Object { Note "  объект $_ : scenes\batch$_.blend" }
  }

  'down' {
    Step 'Остановка процессов стенда'
    $pids = Load-Pids
    if (-not $pids) { Note 'Нет записи о процессах — нечего останавливать.'; break }
    foreach ($name in 'proxy', 'comfyui') {
      $id = $pids.$name
      if ($id -and (Get-Process -Id $id -ErrorAction SilentlyContinue)) {
        Stop-Process -Id $id -Force
        Note "остановлен $name (PID $id)"
      }
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
    Sample-Resources 'stand_down' | Format-List
  }
}
