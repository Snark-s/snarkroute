[CmdletBinding()]
param(
  [ValidateSet('install','run','clean')][string]$Action = 'run',
  [Parameter(Mandatory=$true)][string]$Root,
  [string]$TorchIndexUrl,
  [string]$ModelId,
  [string]$InputDir,
  [switch]$PermitInstall,
  [switch]$PermitClean
)

$ErrorActionPreference = 'Stop'
$repoUrl = 'https://github.com/kandinskylab/kandinsky-image-sr.git'
$repoDir = Join-Path $Root 'src'
$venvDir = Join-Path $Root '.venv'
$outDir = Join-Path $Root 'results'
$logDir = Join-Path $Root 'logs'
$manifest = Join-Path $Root 'trial-manifest.json'

function Require-InstallPermit {
  if (-not $PermitInstall) { throw 'Установка заблокирована: повторите с -PermitInstall после разрешения владельца.' }
}
function Run([string]$File, [string[]]$Args) {
  & $File @Args
  if ($LASTEXITCODE -ne 0) { throw "Команда завершилась с кодом $LASTEXITCODE : $File $($Args -join ' ')" }
}
function Python([string[]]$Args) { Run (Join-Path $venvDir 'Scripts\python.exe') $Args }

if ($Action -eq 'clean') {
  if (-not $PermitClean) { throw 'Очистка заблокирована: повторите с -PermitClean после решения об отказе/завершении теста.' }
  if (-not (Test-Path -LiteralPath $Root)) { exit 0 }
  $resolved = [IO.Path]::GetFullPath($Root)
  if ($resolved -eq [IO.Path]::GetPathRoot($resolved)) { throw 'Отказ: нельзя очищать корень диска.' }
  Remove-Item -LiteralPath $venvDir, $repoDir -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $manifest -Force -ErrorAction SilentlyContinue
  exit 0
}

if ([IO.Path]::GetFullPath($Root) -eq [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Root))) { throw 'Root не может быть корнем диска.' }
New-Item -ItemType Directory -Force -Path $Root, $logDir, $outDir | Out-Null

if ($Action -eq 'install') {
  Require-InstallPermit
  if ([string]::IsNullOrWhiteSpace($TorchIndexUrl)) { throw 'Укажите TorchIndexUrl, соответствующий CUDA тестового GPU.' }
  if ([string]::IsNullOrWhiteSpace($ModelId)) { throw 'Укажите точный HF ModelId после проверки его license/размера.' }
  if (Test-Path -LiteralPath $repoDir) { throw "Исходники уже существуют: $repoDir; не перезаписываю стенд." }
  Run 'git' @('clone','--branch','main','--depth','1',$repoUrl,$repoDir)
  Run 'py' @('-3.10','-m','venv',$venvDir)
  Python @('-m','pip','install','--upgrade','pip')
  Python @('-m','pip','install','torch>=2.6','--index-url',$TorchIndexUrl)
  Python @('-m','pip','install','diffusers>=0.41','transformers','accelerate','safetensors','Pillow','psutil')
  Python @('-m','pip','install','-e',$repoDir)
  Set-Content -LiteralPath $manifest -Encoding UTF8 -Value (@{
    repository=$repoUrl; branch='main'; modelId=$ModelId; torchIndexUrl=$TorchIndexUrl;
    installedAt=(Get-Date).ToUniversalTime().ToString('o'); status='installed-only'
  } | ConvertTo-Json -Depth 4)
  exit 0
}

if ($Action -eq 'run') {
  if (-not (Test-Path -LiteralPath (Join-Path $venvDir 'Scripts\python.exe'))) { throw "Нет venv: $venvDir. Сначала install после разрешения владельца." }
  if ([string]::IsNullOrWhiteSpace($ModelId)) { throw 'Укажите тот же точный HF ModelId.' }
  if ([string]::IsNullOrWhiteSpace($InputDir) -or -not (Test-Path -LiteralPath $InputDir)) { throw 'Укажите существующий InputDir с копиями тестовых изображений.' }
  $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
  $runDir = Join-Path $outDir $stamp
  New-Item -ItemType Directory -Force -Path $runDir | Out-Null
  $gpu = & nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>&1
  $probe = @'
import json, torch
print(json.dumps({"torch":torch.__version__,"cuda":torch.version.cuda,"cuda_available":torch.cuda.is_available(),"bf16_supported":bool(torch.cuda.is_available() and torch.cuda.is_bf16_supported()),"gpu":torch.cuda.get_device_name(0) if torch.cuda.is_available() else None}))
'@
  $probe | Python @('-') | Tee-Object -FilePath (Join-Path $runDir 'environment.json')
  $gpu | Set-Content -LiteralPath (Join-Path $runDir 'nvidia-smi.csv') -Encoding UTF8
  $env:HF_HOME = Join-Path $Root 'hf-cache'
  $script = Join-Path $repoDir 'scripts\run_inference.py'
  if (-not (Test-Path -LiteralPath $script)) { throw "Не найден заявленный скрипт: $script; остановка вместо догадки о CLI." }
  foreach ($factor in @(1,4)) {
    $factorDir = Join-Path $runDir "x$factor"; New-Item -ItemType Directory -Force -Path $factorDir | Out-Null
    $timer = [Diagnostics.Stopwatch]::StartNew()
    Python @($script,'--model_id',$ModelId,'--input_dir',$InputDir,'--output_dir',$factorDir,'--upscale_factor',"$factor") 2>&1 | Tee-Object -FilePath (Join-Path $factorDir 'inference.log')
    $timer.Stop()
    [pscustomobject]@{factor=$factor; elapsedSeconds=$timer.Elapsed.TotalSeconds; outputDir=$factorDir} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $factorDir 'timing.json') -Encoding UTF8
    Get-ChildItem -LiteralPath $factorDir -File -Include *.png,*.jpg,*.jpeg,*.webp | ForEach-Object {
      $hash=Get-FileHash $_.FullName -Algorithm SHA256
      $dimensions = (Python @('-c','import json,sys; from PIL import Image; im=Image.open(sys.argv[1]); print(json.dumps({"width":im.width,"height":im.height}))', $_.FullName) | ConvertFrom-Json)
      [pscustomobject]@{file=$_.Name;sha256=$hash.Hash;width=[int]$dimensions.width;height=[int]$dimensions.height}
    } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $factorDir 'artifacts.json') -Encoding UTF8
  }
  exit 0
}

throw "Неизвестное действие: $Action"
