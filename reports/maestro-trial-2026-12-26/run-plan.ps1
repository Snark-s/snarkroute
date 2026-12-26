<#
.SYNOPSIS
  Прогон плана проверки Maestro на изолированном стенде (шаги 4–9), с замерами в evidence\.

.DESCRIPTION
  Поднимает Maestro только на 127.0.0.1, ведёт анализ дорожки, два прогона планирования
  Director Manual Mode, пробные клипы, полный трек, повтор одного клипа, экспорт и проверку
  после перезапуска. Везде, где план требует ручного утверждения или человеческой оценки,
  скрипт останавливается и просит человека — он не подменяет рецензию.

  Маршруты API взяты из app/launch.py ревизии стенда:
    POST /api/v1/audio/analyze          GET /api/v1/audio/analyze/status
    POST /api/v1/director/v2/plan       POST /api/v1/director/pipeline/start
    GET  /api/v1/director/queue         GET  /api/v1/jobs
    GET  /api/v1/system-stats           GET  /api/v1/llm/status
    GET  /api/v1/models/downloads/status  GET /api/v1/storage/usage

  Запускать только после «да» владельца и с выданным тяжёлым резервом ресурсов
  (agent_resource_acquire, класс heavy) — иначе испытание отнимет видеокарту у Мастерской.

.EXAMPLE
  powershell -File run-plan.ps1 -Root I:\AI\trials\maestro -Track D:\music\test40.wav -Confirm
#>
[CmdletBinding()]
param(
  [string] $Root = 'I:\AI\trials\maestro',
  [Parameter(Mandatory = $false)][string] $Track,
  [string] $CharacterRef,
  [int]    $Port = 7871,
  [string] $VideoModel = 'ltx2_25',      # вариант A сметы; вариант B — minimax_h3_ref2va
  [string] $Writer = 'saluki_27b',
  [int]    $ClipSeconds = 10,
  [switch] $Confirm
)

$ErrorActionPreference = 'Stop'
$dry = -not $Confirm
$base = "http://127.0.0.1:$Port"
$evidence = Join-Path $Root 'evidence'
$logs = Join-Path $Root 'logs'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

function Step([string] $n, [string] $title) { Write-Host ''; Write-Host "== Шаг $n. $title" -ForegroundColor Cyan }
function Manual([string] $what) {
  Write-Host "  ЧЕЛОВЕК: $what" -ForegroundColor Yellow
  if (-not $dry) { Read-Host '  Нажми Enter, когда сделано' | Out-Null }
}
function Api([string] $method, [string] $path, $body) {
  $url = "$base$path"
  if ($dry) { Write-Host "  [сухой прогон] $method $url" -ForegroundColor DarkGray; return $null }
  $call = @{ Method = $method; Uri = $url; TimeoutSec = 600 }
  if ($body) { $call.Body = ($body | ConvertTo-Json -Depth 8); $call.ContentType = 'application/json' }
  Invoke-RestMethod @call
}
function Save([string] $name, $data) {
  $file = Join-Path $evidence $name
  if ($dry) { Write-Host "  [сухой прогон] сохранить $file" -ForegroundColor DarkGray; return }
  $data | ConvertTo-Json -Depth 12 | Set-Content -Path $file -Encoding UTF8
}
function Stats([string] $name) {
  # Пиковые VRAM/RAM берём и у стенда, и у NVIDIA: один источник может врать.
  $s = Api GET '/api/v1/system-stats'
  if ($s) { Save "stats-$name.json" $s }
  $smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
  if ($smi -and -not $dry) {
    & $smi.Source --query-gpu=memory.used,memory.total,utilization.gpu --format=csv,noheader |
      Add-Content (Join-Path $evidence 'gpu-samples.csv')
  }
}

if (-not $dry -and -not $Track) { throw 'Нужна дорожка 30–45 с: -Track <файл>. Права на неё должны быть чистыми.' }

Step '0' 'Окружение стенда и предусловия'
$standEnv = Join-Path $Root 'stand.env'
if (Test-Path $standEnv) {
  Get-Content $standEnv | ForEach-Object {
    if ($_ -match '^([A-Za-z_][A-Za-z0-9_]*)=(.*)$') { Set-Item -Path "env:$($Matches[1])" -Value $Matches[2] }
  }
  Write-Host "  Переменные стенда загружены из $standEnv"
} elseif (-not $dry) { throw "Нет $standEnv — сначала install-stand.ps1 -Confirm." }
if (-not $dry) { New-Item -ItemType Directory -Force -Path $evidence, $logs | Out-Null }

Step '1' 'Зафиксировать версии до запуска'
if (-not $dry) {
  @(
    "дата: $(Get-Date -Format o)",
    "ревизия: $(git -C (Join-Path $Root 'repo') rev-parse HEAD)",
    "VERSION: $(Get-Content (Join-Path $Root 'repo\VERSION'))",
    "ОС: $([System.Environment]::OSVersion.VersionString)",
    "видеомодель: $VideoModel; писатель: $Writer; клип до $ClipSeconds с; 720p"
  ) | Set-Content (Join-Path $evidence "versions-$stamp.txt")
  $smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
  if ($smi) { & $smi.Source --query-gpu=name,memory.total,driver_version --format=csv | Add-Content (Join-Path $evidence "versions-$stamp.txt") }
}

Step '2' 'Старт Maestro только на 127.0.0.1'
$py = Join-Path $Root 'venv\Scripts\python.exe'
$app = Join-Path $Root 'repo\app'
if ($dry) { Write-Host "  [сухой прогон] $py launch.py (SERVER_PORT=$Port, PINOKIO_SHARE_LOCAL=false)" -ForegroundColor DarkGray }
else {
  $proc = Start-Process -FilePath $py -ArgumentList 'launch.py' -WorkingDirectory $app -PassThru `
    -RedirectStandardOutput (Join-Path $logs "server-$stamp.out.log") -RedirectStandardError (Join-Path $logs "server-$stamp.err.log")
  $proc.Id | Set-Content (Join-Path $Root 'server.pid')
  $deadline = (Get-Date).AddMinutes(10)
  do {
    Start-Sleep -Seconds 5
    $up = try { (Invoke-WebRequest -Uri "$base/api/v1/system-stats" -TimeoutSec 10 -UseBasicParsing).StatusCode -eq 200 } catch { $false }
  } until ($up -or (Get-Date) -gt $deadline)
  if (-not $up) { throw "Maestro не ответил на $base за 10 минут — смотри $logs\server-$stamp.err.log" }
}
Stats 'start'
Save 'preflight.json' (Api GET '/api/v1/system/preflight')
Save 'llm-status.json' (Api GET '/api/v1/llm/status')

Step '3' 'Исходники испытания'
Manual "Загрузить дорожку ($Track) и синтетический референс персонажа ($CharacterRef) в проект Director; записать три обязательных действия и фиксированный стиль в концепт (обычным языком, без JSON)."
Manual 'В настройках: писатель — локальный, провайдер Local; внешние LLM (OpenAI/Anthropic/LM Studio) выключены; NSFW выключен; FastH3, Veda, DLSS, community checkpoints и сторонние LoRA не используются.'

Step '4' 'Анализ дорожки и план в Manual Mode (прогон 1)'
Save 'analyze-1.json' (Api POST '/api/v1/audio/analyze' @{ audio_path = $Track })
Save 'analyze-1-status.json' (Api GET '/api/v1/audio/analyze/status')
Save 'clip-limits.json' (Api GET '/api/v1/director/music-clip-limits')
Save 'sections-1.json' (Api POST '/api/v1/audio/plan-structure' @{ audio_path = $Track })
# use_lyrics_context=false — план требует отключить влияние текста песни.
Save 'plan-1.json' (Api POST '/api/v1/director/v2/plan' @{ use_lyrics_context = $false; mode = 'manual'; video_model = $VideoModel; max_clip_seconds = $ClipSeconds; resolution = '1280x720' })
Stats 'plan-1'
Manual 'Сохранить из интерфейса: секции, границы клипов, исходный план, промпты и LLM Planning Log целиком (Dashboard → LLM Planning Log) в evidence\.'

Step '5' 'Прогон 2 — та же дорожка, те же настройки'
Save 'analyze-2.json' (Api POST '/api/v1/audio/analyze' @{ audio_path = $Track })
Save 'plan-2.json' (Api POST '/api/v1/director/v2/plan' @{ use_lyrics_context = $false; mode = 'manual'; video_model = $VideoModel; max_clip_seconds = $ClipSeconds; resolution = '1280x720' })
Stats 'plan-2'
Write-Host '  Критерий «два последовательных прогона без необработанной ошибки» закрывается этими двумя файлами плюс журналами.' -ForegroundColor Gray

Step '6' 'Объективная сверка монтажных точек (критерий 0,25 с)'
if ($dry) { Write-Host "  [сухой прогон] $py check-cutpoints.py --track <...> --plan evidence\plan-1.json" -ForegroundColor DarkGray }
else { & $py (Join-Path $PSScriptRoot 'check-cutpoints.py') --track $Track --plan (Join-Path $evidence 'plan-1.json') --out (Join-Path $evidence 'cutpoints.csv') --tolerance 0.25 }

Step '7' 'Рецензия плана двумя людьми (не автоматизируется)'
Manual 'Два рецензента независимо проверяют монтажные точки, порядок трёх обязательных действий, разнообразие планов и логическую полноту; заполняют review-plan-A.csv и review-plan-B.csv. Разрешён не более одного цикла ручной правки до рендера.'

Step '8' 'Три пробных клипа, 720p, консервативная длительность'
Save 'queue-before.json' (Api GET '/api/v1/director/queue')
Save 'pipeline-trial.json' (Api POST '/api/v1/director/pipeline/start' @{ mode = 'manual'; only_clips = @(0, 1, 2); resolution = '1280x720'; max_clip_seconds = $ClipSeconds })
Stats 'trial-clips'
Save 'jobs-trial.json' (Api GET '/api/v1/jobs')
Save 'downloads.json' (Api GET '/api/v1/models/downloads/status')
Save 'storage-after-trial.json' (Api GET '/api/v1/storage/usage')
Write-Host '  В renders.csv должны попасть: клип, модель, разрешение, кадры, шаги, seed, время, пик VRAM/RAM, ошибка.' -ForegroundColor Gray

Step '9' 'Полный фрагмент, повтор одного слабого клипа, сборка'
Manual 'Если пробные клипы успешны — завершить весь фрагмент, затем перегенерировать один слабый клип БЕЗ перезапуска проекта (кнопка повторного рендера клипа) и собрать результат с исходной дорожкой в Editor.'
Stats 'full-run'
Save 'jobs-full.json' (Api GET '/api/v1/jobs')

Step '10' 'Повторяемость: тот же план, те же настройки и seeds'
Save 'pipeline-repeat.json' (Api POST '/api/v1/director/pipeline/start' @{ mode = 'manual'; reuse_seeds = $true; resolution = '1280x720'; max_clip_seconds = $ClipSeconds })
Stats 'repeat'

Step '11' 'Экспорт без апскейла и измерения длительности'
Manual 'Экспортировать монтаж из Editor без апскейла в evidence\export.mp4.'
if (-not $dry) {
  $ffCmd = Get-Command ffprobe -ErrorAction SilentlyContinue
  $ff = if ($ffCmd) { $ffCmd.Source } else { $null }
  if ($ff) {
    & $ff -v error -show_entries format=duration -of default=nw=1:nk=1 $Track | Set-Content (Join-Path $evidence 'duration-audio.txt')
    & $ff -v error -show_entries format=duration,nb_streams -show_entries stream=r_frame_rate -of json (Join-Path $evidence 'export.mp4') |
      Set-Content (Join-Path $evidence 'duration-video.json')
  } else { Write-Warning 'ffprobe не найден: длительности измерить нечем.' }
}
Manual 'Покадрово проверить стыки и непрерывность персонажа; заполнить seams.md и review-frames-A/B.csv по рубрике из отчёта.'

Step '12' 'Перезапуск и восстановление проекта'
if (-not $dry) {
  $serverPid = Get-Content (Join-Path $Root 'server.pid')
  Stop-Process -Id $serverPid -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 10
  Write-Host '  Запусти run-plan.ps1 заново с -Confirm и шагом проверки: открыть проект, убедиться, что ручные правки и выбор моделей на месте, повторно отрендерить один клип.'
}
Manual 'Зафиксировать в restart.log: сохранились ли правки, выбранные модели и возможность повторного рендера одного клипа.'

Step '13' 'Реестр лицензий фактически загруженного'
if (-not $dry) {
  Get-ChildItem -Path (Join-Path $Root 'repo\app\ckpts'), (Join-Path $Root 'cache\hf') -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Length -gt 50MB } |
    Select-Object FullName, @{n = 'GiB'; e = { [math]::Round($_.Length / 1GB, 2) } } |
    Export-Csv -Path (Join-Path $evidence 'downloaded-weights.csv') -NoTypeInformation -Encoding UTF8
  Write-Host '  Дальше вручную дополнить licenses.csv: источник, ревизия, SHA-256, лицензия весов, коммерческие ограничения, требования атрибуции.' -ForegroundColor Gray
}

Write-Host ''
if ($dry) { Write-Host 'Сухой прогон завершён: ничего не запускалось и не генерировалось.' -ForegroundColor Yellow }
else { Write-Host "Прогон завершён. Доказательства: $evidence" -ForegroundColor Green }
