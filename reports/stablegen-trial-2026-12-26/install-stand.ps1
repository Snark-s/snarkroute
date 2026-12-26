<#
.SYNOPSIS
  Изолированный стенд StableGen для испытания Технорадара (задача t-20261226-7a0c39c9).

.DESCRIPTION
  Ставит StableGen 0.5.0 и его собственный ComfyUI целиком внутри одной папки: свой Python 3.12,
  свой torch, свои кэши, отдельный профиль Blender. Ничего за пределами -Root не создаётся и не
  меняется; рабочие установки Blender, Stable Diffusion и общие модели в I:\AI\models не трогаются.

  По умолчанию только ПЕЧАТАЕТ план и проверяет предусловия (сухой прогон): вызываются штатные
  режимы установщика --status --json и --plan --json, которые ничего не меняют. Реальная установка
  требует -Confirm и разрешения владельца: она качает ~40 ГБ.

  Лицензионные уведомления намеренно НЕ принимаются: --accept-notices не передаётся, поэтому
  некоммерческие пакеты (Qwen Image 2.1 = 13/15, FIBO 2.0 = 17) установиться не могут даже по ошибке.

.PARAMETER Root
  Корень стенда. По умолчанию I:\AI\trials\stablegen (на I: свободно больше всего).

.PARAMETER Revision
  Ревизия StableGen. По умолчанию HEAD main 68f2d165 (= релиз v0.5.0, 04.11.2026).
  Версия, которую смотрел Технорадар: 1cabae1db832e3da0abb3a6d142284b41a58db32 (v0.3.1).

.PARAMETER Packages
  Пакеты установщика. По умолчанию 2,8,10 — коммерчески чистый профиль А:
    2  = core + preset essentials (IPAdapter, CLIP Vision H/G, SDXL Lightning 8-step, ControlNet Depth)
    8  = TRELLIS.2 на родных узлах ComfyUI (TRELLIS.2 4B, shape/texture VAE, DINOv3, BiRefNet)
    10 = PBR: узлы Marigold IID и StableDelight + модель yoso-delight
  Пакеты 3 и 4 НЕ используются: в них входят Hyper-SDXL LoRA с лицензией "Unknown (User to verify)".
  Профиль Б (локальная правка на Qwen Image Edit 2509, Apache 2.0): -Packages '2,5,8,10'.

.NOTES
  Запускать в pwsh 7 (UTF-8). Windows PowerShell 5.1 читает .ps1 как cp1251 и ломается на
  кириллице в строках — это проверено: Parser::ParseFile под 5.1 даёт ошибки, под pwsh 7 чисто.

.EXAMPLE
  pwsh -File install-stand.ps1                  # сухой прогон: план, проверки, --status/--plan
  pwsh -File install-stand.ps1 -Confirm         # установка (только после «да» владельца)
#>
[CmdletBinding()]
param(
  [string] $Root        = 'I:\AI\trials\stablegen',
  [string] $Revision    = '68f2d165fdcdead669d322a86e6dc39887381354',
  [string] $AddonAsset  = 'https://github.com/sakalond/StableGen/releases/download/v0.5.0/StableGen-0.5.0-windows-x64.zip',
  [string] $Packages    = '2,8,10',
  [string] $BlenderExe  = 'C:\Program Files\Blender Foundation\Blender 5.2\blender.exe',
  [int]    $ComfyPort   = 8188,
  [int]    $MinFreeGb   = 100,
  [switch] $WithCheckpoint = $true,
  [switch] $Confirm
)

$ErrorActionPreference = 'Stop'
$dry = -not $Confirm

$paths = [ordered]@{
  comfyRoot = Join-Path $Root 'comfy'            # сюда --create-comfyui кладёт ComfyUI, tools, cache
  comfy     = Join-Path $Root 'comfy\ComfyUI'
  addon     = Join-Path $Root 'addon'
  blender   = Join-Path $Root 'blender-portable' # отдельный профиль Blender (BLENDER_USER_RESOURCES)
  scenes    = Join-Path $Root 'scenes'
  out       = Join-Path $Root 'out'
  evidence  = Join-Path $Root 'evidence'
  logs      = Join-Path $Root 'logs'
  tmp       = Join-Path $Root 'tmp'
}

function Step([string] $title) { Write-Host ''; Write-Host "== $title" -ForegroundColor Cyan }
function Act([string] $what, [scriptblock] $body) {
  if ($dry) { Write-Host "  [сухой прогон] $what" -ForegroundColor DarkGray; return }
  Write-Host "  $what" -ForegroundColor Gray
  & $body
  if ($LASTEXITCODE -ne 0 -and $null -ne $LASTEXITCODE) { throw "Шаг завершился с кодом $LASTEXITCODE : $what" }
}

Step 'Предусловия (только чтение)'

$drive = (Split-Path -Qualifier $Root).TrimEnd(':')
$freeGb = [math]::Round((Get-PSDrive -Name $drive).Free / 1GB, 1)
Write-Host "  Свободно на ${drive}: $freeGb ГБ (нужно не меньше $MinFreeGb ГБ)"
if ($freeGb -lt $MinFreeGb) { throw "Мало места: $freeGb ГБ < $MinFreeGb ГБ. План проверки требует 100 ГБ." }

if (-not (Test-Path $BlenderExe)) {
  throw "Не найден Blender: $BlenderExe. StableGen поддерживает 4.2-4.5 и 5.1+; Blender 5.0 и 4.1 не подходят."
}
$blenderVersion = (Get-Item $BlenderExe).VersionInfo.ProductVersion
Write-Host "  Blender: $BlenderExe ($blenderVersion)"

foreach ($exe in 'python', 'git') {
  $found = Get-Command $exe -ErrorAction SilentlyContinue
  if (-not $found) { throw "Не найден $exe — установщику StableGen нужны Python 3.8+ и Git." }
  Write-Host "  $exe : $($found.Source)"
}

$smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($smi) { & $smi.Source --query-gpu=name,memory.total,memory.free,driver_version --format=csv,noheader }
else { Write-Warning 'nvidia-smi не найден: без NVIDIA GPU TRELLIS.2 и SkinTokens не работают.' }

# Порт стенда не должен конфликтовать ни с чем живым. В service-endpoints.json 8188 и 8189 не заведены:
# это временные порты испытания, в реестр Мастерской они не добавляются.
foreach ($p in @($ComfyPort, ($ComfyPort + 1))) {
  $busy = Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue
  if ($busy) { throw "Порт $p уже занят (PID $($busy.OwningProcess)). Выбери другой через -ComfyPort." }
  Write-Host "  Порт $p свободен"
}

Step 'Каталоги стенда'
foreach ($key in $paths.Keys) { Act "создать $($paths[$key])" { New-Item -ItemType Directory -Force -Path $paths[$key] | Out-Null } }

Step 'Переменные окружения стенда (stand.env)'
# Всё, что иначе уехало бы в общий профиль пользователя или в общий I:\AI\hf_cache, уводится внутрь стенда.
$envMap = [ordered]@{
  HF_HOME                  = Join-Path $Root 'cache\hf'
  HUGGINGFACE_HUB_CACHE    = Join-Path $Root 'cache\hf'
  TORCH_HOME               = Join-Path $Root 'cache\torch'
  PIP_CACHE_DIR            = Join-Path $Root 'cache\pip'
  UV_CACHE_DIR             = Join-Path $Root 'comfy\cache\uv'
  TMP                      = $paths.tmp
  TEMP                     = $paths.tmp
  HF_HUB_DISABLE_TELEMETRY = '1'
  BLENDER_USER_RESOURCES   = $paths.blender      # отдельный профиль: рабочий Blender не трогаем
}
$standEnv = Join-Path $Root 'stand.env'
$lines = $envMap.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }
if ($dry) { Write-Host "  [сухой прогон] записать $standEnv :"; $lines | ForEach-Object { Write-Host "      $_" -ForegroundColor DarkGray } }
else { Set-Content -Path $standEnv -Value $lines -Encoding UTF8 }
foreach ($pair in $envMap.GetEnumerator()) { Set-Item -Path "env:$($pair.Key)" -Value $pair.Value }

Step "Аддон StableGen на ревизии $Revision"
$zip = Join-Path $paths.tmp 'StableGen-windows-x64.zip'
Act "скачать $AddonAsset" { Invoke-WebRequest -Uri $AddonAsset -OutFile $zip }
Act 'распаковать аддон' { Expand-Archive -Path $zip -DestinationPath $paths.addon -Force }
# installer.py берём по той же ревизии, что и аддон: это один файл и он самодостаточен.
$installer = Join-Path $paths.addon 'installer.py'
Act 'скачать installer.py той же ревизии' {
  Invoke-WebRequest -OutFile $installer `
    -Uri "https://raw.githubusercontent.com/sakalond/StableGen/$Revision/stablegen/setup/installer.py"
}
Act 'зафиксировать ревизию и хеши в evidence' {
  $sha = (Get-FileHash $zip -Algorithm SHA256).Hash
  @(
    "stablegen_revision=$Revision",
    "addon_asset=$AddonAsset",
    "addon_sha256=$sha",
    "installer_sha256=$((Get-FileHash $installer -Algorithm SHA256).Hash)",
    "blender=$BlenderExe ($blenderVersion)",
    "packages=$Packages",
    "captured=$(Get-Date -Format o)"
  ) | Set-Content (Join-Path $paths.evidence 'revision.txt') -Encoding UTF8
}

Step 'Собственный ComfyUI стенда (uv, MinGit, Python 3.12, torch 2.9.0, ComfyUI v0.43.0)'
# --create-comfyui сам умеет --dry-run: в сухом прогоне он печатает план и объём загрузки, ничего не меняя.
if ($dry) {
  & python $installer --create-comfyui $paths.comfyRoot --dry-run
} else {
  & python $installer --create-comfyui $paths.comfyRoot
  if ($LASTEXITCODE -ne 0) { throw "create-comfyui завершился с кодом $LASTEXITCODE" }
}

Step 'Состояние ComfyUI и план пакетов (ничего не меняется в обоих режимах)'
& python $installer $paths.comfy --status --json | Tee-Object -FilePath (Join-Path $paths.evidence 'installer-status.json')
& python $installer $paths.comfy --packages $Packages --plan --json | Tee-Object -FilePath (Join-Path $paths.evidence 'installer-plan.json')

Step "Пакеты $Packages (профиль А: коммерчески чистый)"
Act "installer.py --packages $Packages --yes" {
  & python $installer $paths.comfy --packages $Packages --yes --events --log (Join-Path $paths.logs 'installer.log')
}

if ($WithCheckpoint) {
  Step 'Чекпойнт RealVisXL V5.0 fp16 (OpenRAIL++, 6,462 ГиБ) — отдельно, мимо пакетов 3/4'
  # Пакеты 3 и 4 тянут Hyper-SDXL LoRA с неизвестной лицензией, поэтому чекпойнт качаем сами.
  $ckpt = Join-Path $paths.comfy 'models\checkpoints\RealVisXL_V5.0_fp16.safetensors'
  Act 'скачать RealVisXL V5.0 fp16' {
    New-Item -ItemType Directory -Force -Path (Split-Path $ckpt) | Out-Null
    Invoke-WebRequest -OutFile $ckpt `
      -Uri 'https://huggingface.co/SG161222/RealVisXL_V5.0/resolve/main/RealVisXL_V5.0_fp16.safetensors?download=true'
  }
  Act 'записать SHA-256 чекпойнта' {
    "RealVisXL_V5.0_fp16.safetensors=$((Get-FileHash $ckpt -Algorithm SHA256).Hash)" |
      Add-Content (Join-Path $paths.evidence 'revision.txt')
  }
}

Step 'Проверка установки (файлы на месте, ComfyUI регистрирует нужные узлы)'
Act 'installer.py --verify --verify-hashes' {
  & python $installer $paths.comfy --packages $Packages --verify --verify-hashes --verify-timeout 900 |
    Tee-Object -FilePath (Join-Path $paths.evidence 'installer-verify.txt')
}

Step 'Аддон в отдельный профиль Blender'
# Ставим расширение в профиль стенда, а не в рабочий: BLENDER_USER_RESOURCES уже указывает в стенд.
Act 'blender --command extension install-file' {
  & $BlenderExe --background --factory-startup `
    --command extension install-file --repo user_default --enable $zip
}

Step 'Итог'
if ($dry) {
  Write-Host '  Ничего не установлено: это был сухой прогон.' -ForegroundColor Yellow
  Write-Host '  Реальная установка: install-stand.ps1 -Confirm (после «да» владельца).' -ForegroundColor Yellow
  Write-Host '  Некоммерческие пакеты (13, 15, 17) исключены: --accept-notices не передаётся.' -ForegroundColor Yellow
} else {
  Write-Host "  Стенд готов: $Root" -ForegroundColor Green
  Write-Host "  Прогон плана: run-plan.ps1 -Root `"$Root`"" -ForegroundColor Green
  Write-Host '  В панели StableGen выбрать «Connect to a server» и адрес 127.0.0.1:' -NoNewline -ForegroundColor Green
  Write-Host "$($ComfyPort + 1) (прокси), не $ComfyPort." -ForegroundColor Green
}
