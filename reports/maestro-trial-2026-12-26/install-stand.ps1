<#
.SYNOPSIS
  Изолированный стенд Maestro для испытания Технорадара (задача t-20261226-63d69ea3).

.DESCRIPTION
  Повторяет установку автора (install.js + torch.js) без Pinokio, целиком внутри одной папки:
  свой CPython 3.10, свой venv, свои кэши. Ничего за пределами -Root не создаётся и не меняется.

  По умолчанию только ПЕЧАТАЕТ план и проверяет предусловия (режим -WhatIf). Реальная установка
  требует -Confirm и разрешения владельца: она качает десятки гигабайт.

.PARAMETER Root
  Корень стенда. По умолчанию I:\AI\trials\maestro (на I: больше всего свободного места).

.PARAMETER Revision
  Ревизия репозитория. По умолчанию 4.6.1 (b73f562...). Для версии, которую смотрел Технорадар,
  передать 6a3845db983e6078c7d71a4fe246e5e055a1765a (3.2.5).

.EXAMPLE
  powershell -File install-stand.ps1                 # сухой прогон: план и проверки, без установки
  powershell -File install-stand.ps1 -Confirm        # установка (только после «да» владельца)
#>
[CmdletBinding()]
param(
  [string] $Root = 'I:\AI\trials\maestro',
  [string] $Revision = 'b73f562042f8ecf532724f593c6f5d54eb7ea498',
  [string] $RepoUrl = 'https://github.com/blizaine/maestro',
  [int]    $Port = 7871,
  [int]    $MinFreeGb = 150,
  [switch] $Confirm
)

$ErrorActionPreference = 'Stop'
$dry = -not $Confirm

$paths = [ordered]@{
  repo     = Join-Path $Root 'repo'
  python   = Join-Path $Root 'python'
  venv     = Join-Path $Root 'venv'
  cache    = Join-Path $Root 'cache'
  logs     = Join-Path $Root 'logs'
  evidence = Join-Path $Root 'evidence'
  tools    = Join-Path $Root 'tools'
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
$free = (Get-PSDrive -Name $drive).Free
$freeGb = [math]::Round($free / 1GB, 1)
Write-Host "  Свободно на ${drive}: $freeGb ГБ (нужно не меньше $MinFreeGb ГБ)"
if ($freeGb -lt $MinFreeGb) { throw "Мало места: $freeGb ГБ < $MinFreeGb ГБ. README Maestro требует 150 ГБ." }

foreach ($exe in 'git', 'node', 'npm') {
  $found = Get-Command $exe -ErrorAction SilentlyContinue
  if (-not $found) { throw "Не найден $exe — он нужен для установки (клон и сборка UI)." }
  Write-Host "  $exe : $($found.Source)"
}

# Драйвер и карта: Maestro требует NVIDIA CUDA; Sol-ускорение на Ampere (RTX 30) не работает,
# остаётся SageAttention — это ожидаемо и не ошибка.
$smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($smi) { & $smi.Source --query-gpu=name,memory.total,driver_version --format=csv,noheader }
else { Write-Warning 'nvidia-smi не найден: без NVIDIA CUDA Maestro не запустится.' }

Step 'Каталоги стенда'
foreach ($key in $paths.Keys) { Act "создать $($paths[$key])" { New-Item -ItemType Directory -Force -Path $paths[$key] | Out-Null } }
foreach ($sub in 'hf', 'torch', 'pip', 'uv', 'npm', 'tmp', 'pythons') {
  Act "создать $(Join-Path $paths.cache $sub)" { New-Item -ItemType Directory -Force -Path (Join-Path $paths.cache $sub) | Out-Null }
}

Step 'Переменные окружения стенда (stand.env)'
# Всё, что иначе уехало бы в общий профиль пользователя, уводится внутрь стенда.
$envMap = [ordered]@{
  HF_HOME               = Join-Path $paths.cache 'hf'
  HUGGINGFACE_HUB_CACHE = Join-Path $paths.cache 'hf'
  TORCH_HOME            = Join-Path $paths.cache 'torch'
  PIP_CACHE_DIR         = Join-Path $paths.cache 'pip'
  UV_CACHE_DIR          = Join-Path $paths.cache 'uv'
  UV_PYTHON_INSTALL_DIR = Join-Path $paths.cache 'pythons'
  npm_config_cache      = Join-Path $paths.cache 'npm'
  TMP                   = Join-Path $paths.cache 'tmp'
  TEMP                  = Join-Path $paths.cache 'tmp'
  SERVER_PORT           = "$Port"
  PINOKIO_SHARE_LOCAL   = 'false'   # только 127.0.0.1, без доступа из сети
  HF_HUB_DISABLE_TELEMETRY = '1'
}
$standEnv = Join-Path $Root 'stand.env'
$lines = $envMap.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }
if ($dry) { Write-Host "  [сухой прогон] записать $standEnv :"; $lines | ForEach-Object { Write-Host "      $_" -ForegroundColor DarkGray } }
else { Set-Content -Path $standEnv -Value $lines -Encoding UTF8 }
foreach ($pair in $envMap.GetEnumerator()) { Set-Item -Path "env:$($pair.Key)" -Value $pair.Value }

Step 'uv и собственный Python 3.10'
# 3.10 обязателен: колесо SageAttention 2.2.0 собрано под cp310. uv ставит standalone-CPython
# внутрь стенда, системный Python и PATH не затрагиваются.
$uv = Join-Path $paths.tools 'uv.exe'
Act 'скачать uv (astral-sh/uv, MIT/Apache-2.0)' {
  $zip = Join-Path $paths.cache 'tmp\uv.zip'
  Invoke-WebRequest -Uri 'https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-pc-windows-msvc.zip' -OutFile $zip
  Expand-Archive -Path $zip -DestinationPath $paths.tools -Force
}
Act 'uv python install 3.10' { & $uv python install 3.10 }
Act 'uv venv --python 3.10' { & $uv venv --python 3.10 $paths.venv }

Step "Клон репозитория на ревизию $Revision"
Act "git clone $RepoUrl" { & git clone --no-checkout $RepoUrl $paths.repo }
Act "git checkout $Revision" { & git -C $paths.repo checkout --detach $Revision }
Act 'записать фактическую ревизию в evidence' {
  & git -C $paths.repo rev-parse HEAD | Set-Content (Join-Path $paths.evidence 'revision.txt')
  Get-Content (Join-Path $paths.repo 'VERSION') | Add-Content (Join-Path $paths.evidence 'revision.txt')
}

Step 'Зависимости приложения (команды из install.js)'
$app = Join-Path $paths.repo 'app'
$env:VIRTUAL_ENV = $paths.venv
Act 'uv pip install -r requirements.txt --index-strategy unsafe-best-match' {
  & $uv pip install --python $paths.venv -r (Join-Path $app 'requirements.txt') --index-strategy unsafe-best-match
}
Act 'uv pip install hf-xet pip' { & $uv pip install --python $paths.venv hf-xet pip }
# requirements-agent-access.txt (MCP Agent Access) намеренно НЕ ставится: стенд не отдаёт
# наружу ни одного интерфейса и не подключается к агентам Мастерской.

Step 'Профиль ускорения RTX 30 (команды из torch.js, ветка Windows без Sol)'
Act 'torch 2.7.1+cu128 / torchvision 0.22.1 / torchaudio 2.7.1 / xformers 0.0.30' {
  & $uv pip install --python $paths.venv torch==2.7.1 torchvision==0.22.1 torchaudio==2.7.1 xformers==0.0.30 `
    --index-url https://download.pytorch.org/whl/cu128 --force-reinstall --no-deps
}
Act 'triton-windows 3.3.1.post19' { & $uv pip install --python $paths.venv triton-windows==3.3.1.post19 }
Act 'SageAttention 2.2.0 (cp310, cu128/torch 2.7.1)' {
  & $uv pip install --python $paths.venv 'https://github.com/woct0rdho/SageAttention/releases/download/v2.2.0-windows/sageattention-2.2.0+cu128torch2.7.1-cp310-cp310-win_amd64.whl'
}
# flash-attn на Ampere не ставим: колесо содержит только sm_89 и падает при первом вызове CUDA.
Act 'uv pip uninstall flash-attn (как в torch.js для не-Sol карт)' { & $uv pip uninstall --python $paths.venv flash-attn }

Step 'Опциональные ядра и компоненты'
$py = Join-Path $paths.venv 'Scripts\python.exe'
foreach ($script in 'scripts/install_gguf_kernels.py', 'scripts/install_wgp_kernels.py', 'scripts/install_sagegp.py') {
  Act "python $script (мягкий no-op, если колеса нет)" { Push-Location $app; & $py $script; Pop-Location }
}
Act 'клон компонента seedvc v1.0.0 (GPL-3.0, отдельный репозиторий)' {
  & git clone --depth 1 --branch v1.0.0 https://github.com/Blizaine/maestro-seedvc (Join-Path $app 'postprocessing\seedvc')
}

Step 'Сборка интерфейса'
Act 'npm install' { Push-Location (Join-Path $paths.repo 'ui'); & npm install; Pop-Location }
Act 'npm run build' { Push-Location (Join-Path $paths.repo 'ui'); & npm run build; Pop-Location }

Step 'Итог'
if ($dry) {
  Write-Host '  Ничего не установлено: это был сухой прогон.' -ForegroundColor Yellow
  Write-Host '  Реальная установка: install-stand.ps1 -Confirm (после «да» владельца).' -ForegroundColor Yellow
} else {
  Write-Host "  Стенд готов: $Root" -ForegroundColor Green
  Write-Host "  Запуск испытания: run-plan.ps1 -Root `"$Root`"" -ForegroundColor Green
  Write-Host '  SAM 3.1 (Inpaint), Tailscale, Web Push, MCP Agent Access и автозапуск не ставились.' -ForegroundColor Green
}
