param(
  [string]$Root = "$PSScriptRoot\sandbox",
  [string]$IrisRepo = "https://github.com/speridlabs/iris-360.git",
  [string]$IrisHfRepo = $env:IRIS_HF_REPO,
  [switch]$ConfirmOwner
)

$ErrorActionPreference = "Stop"
if (-not $ConfirmOwner) { throw "Blocked: pass -ConfirmOwner only after the owner's explicit approval through the Secretary." }
if ([string]::IsNullOrWhiteSpace($IrisHfRepo)) { throw "Set IRIS_HF_REPO to the exact Hugging Face repository after verifying upstream README and licenses." }

$Repo = Join-Path $Root "iris-360"
$Venv = Join-Path $Root ".venv"
$Weights = Join-Path $Root "weights"
$Out = Join-Path $Root "outputs"
$Logs = Join-Path $Root "logs"
New-Item -ItemType Directory -Force -Path $Root,$Weights,$Out,$Logs | Out-Null

# All writes stay under $Root. This script is intentionally not run during stage 1.
git clone --branch main --single-branch $IrisRepo $Repo
py -3.12 -m venv $Venv
& "$Venv\Scripts\python.exe" -m pip install --upgrade pip
& "$Venv\Scripts\python.exe" -m pip install --index-url https://download.pytorch.org/whl/cu130 `
  "torch==2.13.*" `
  "torchvision==0.24.*"
& "$Venv\Scripts\python.exe" -m pip install `
  "diffusers==0.40.0" "transformers==5.15.1" "gradio>=6,<7" `
  "psutil" "pynvml" "pillow"

$env:HF_HOME = Join-Path $Root "hf-cache"
$env:HUGGINGFACE_HUB_CACHE = Join-Path $Root "hf-cache"
& "$Venv\Scripts\python.exe" -m pip install -e $Repo

$prompts = @(
  "A quiet ancient observatory on a desert plateau at blue hour, no people",
  "A lush alien jungle valley with distant waterfalls, cinematic natural light",
  "A small arctic research station under aurora, wide open snow landscape",
  "An ornate underwater temple seen from a surrounding open water space",
  "A stylized volcanic island panorama at sunset, readable horizon and poles"
)
$promptFile = Join-Path $Root "prompts.txt"
$prompts | Set-Content -Encoding utf8 $promptFile

function Run-Variant([string]$Variant) {
  $log = Join-Path $Logs "$Variant.log"
  $before = Get-Date
  & "$Venv\Scripts\python.exe" -m iris360.sample `
    --prompt-file $promptFile --variant $Variant --output-dir (Join-Path $Out $Variant) `
    --weights (Join-Path $Weights $Variant) 2>&1 | Tee-Object -FilePath $log
  $code = $LASTEXITCODE
  [pscustomobject]@{ variant=$Variant; exitCode=$code; started=$before; finished=(Get-Date) } |
    ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $Logs "$Variant.summary.json")
  if ($code -ne 0) { throw "iris360 $Variant failed; see $log" }
}

# Download only after approval, into the isolated directory.
& "$Venv\Scripts\python.exe" -c "from huggingface_hub import snapshot_download; snapshot_download(repo_id=r'$IrisHfRepo', local_dir=r'$(Join-Path $Weights 'fast')', allow_patterns=['*fast*','*.json','*.safetensors','*.model','*.txt'])"
Run-Variant "fast"
& "$Venv\Scripts\python.exe" -c "from huggingface_hub import snapshot_download; snapshot_download(repo_id=r'$IrisHfRepo', local_dir=r'$(Join-Path $Weights 'dev')', allow_patterns=['*dev*','*.json','*.safetensors','*.model','*.txt'])"
Run-Variant "dev"

Write-Host "Outputs are under $Out. Record nvidia-smi dmon, peak RAM/VRAM, viewer/fisheye observations, and license decision before cleanup."
