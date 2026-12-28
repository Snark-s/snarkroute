# ACE Music V1 Flash trial stand - installer (ASCII only, run with pwsh 7).
#
# Without -Approved this is a DRY RUN: it only measures the machine, checks the
# designated port, the toolchain and the free disk space, and prints the download
# ledger. It creates no directory, downloads nothing and installs nothing.
#
# -Approved performs the installation of the PROGRAM only (6.91 MiB, Apache-2.0),
# and requires an explicit -Release tag. -WeightsApproved additionally allows
# `acemusic setup` (the Python inference environment) and `acemusic download`
# (about 10-13 GB of model weights). Both are refused without the owner's answer.
#
# Everything the installer would otherwise put on C: is redirected into -Root
# (see ACE-Music issue #322). The stand lives outside the Workshop working tree
# and outside Y:\Prilozheniya; nothing in the Workshop is touched.

[CmdletBinding()]
param(
  [switch]$Approved,
  [switch]$WeightsApproved,
  [string]$Release = "",
  [string]$Root = "I:\Stands\ace-music-v1-flash",
  [int]$Port = 23765,
  [string]$Repository = "ACE-Music/ACE-Music-V1-Flash",
  # The Workshop port registry. Its folder name is not ASCII, so it is passed in
  # rather than hardcoded: SNARKROUTE_PORT_REGISTRY, else SNARKROUTE_HOME.
  [string]$Registry = $(
    if ($env:SNARKROUTE_PORT_REGISTRY) { $env:SNARKROUTE_PORT_REGISTRY }
    elseif ($env:SNARKROUTE_HOME) { Join-Path $env:SNARKROUTE_HOME "service-endpoints.json" }
    else { "" }
  )
)

$ErrorActionPreference = "Stop"
$script:Failures = 0

function Say([string]$text) { Write-Host $text }
function Head([string]$text) { Write-Host ""; Write-Host ("== " + $text + " ==") }
function Good([string]$text) { Write-Host ("  OK    " + $text) }
function Warn([string]$text) { Write-Host ("  WARN  " + $text) }
function Bad([string]$text) { Write-Host ("  FAIL  " + $text); $script:Failures++ }
function Stop-Install([string]$text) { Write-Host ("  STOP  " + $text); exit 1 }

$Bin       = Join-Path $Root "bin"
$Models    = Join-Path $Root "models"
$Songs     = Join-Path $Root "songs"
$Cache     = Join-Path $Root "cache"
$Artifacts = Join-Path $Root "artifacts"
$Staging   = Join-Path $Root "downloads"

Head "Stand"
Say ("  root            " + $Root)
Say ("  program         " + $Bin + "   (ACEMUSIC_INSTALL_DIR)")
Say ("  models          " + $Models + "   (--models)")
Say ("  songs           " + $Songs + "   (--out)")
Say ("  uv cache        " + (Join-Path $Cache "uv") + "   (UV_CACHE_DIR)")
Say ("  uv python       " + (Join-Path $Cache "python") + "   (UV_PYTHON_INSTALL_DIR)")
Say ("  hugging face    " + (Join-Path $Cache "hf") + "   (HF_HOME)")
Say ("  artifacts       " + $Artifacts)
Say ("  service address http://127.0.0.1:" + $Port + "   (--port, pinned; no 23765-23784 drift)")

Head "Preflight"

# 1. The port designated in the registry proposal must be free, and the service
#    must not be able to drift onto a Workshop port: --port pins it.
$busy = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
if ($busy.Count -eq 0) { Good ("port " + $Port + " is free") } else { Bad ("port " + $Port + " is already listening") }

if ($Registry -and (Test-Path -LiteralPath $Registry)) {
  $taken = (Get-Content -LiteralPath $Registry -Raw | ConvertFrom-Json).services.PSObject.Properties |
    Where-Object { $_.Value.port -eq $Port }
  if ($taken) { Bad ("port " + $Port + " is already claimed in service-endpoints.json by " + $taken.Name) }
  else { Good ("port " + $Port + " is not claimed in service-endpoints.json") }
} else {
  Warn "port registry not given (set SNARKROUTE_PORT_REGISTRY or -Registry) - check the port by hand"
}

# 2. No earlier ACE Music installation anywhere, so the trial starts clean and
#    the cleanup step can delete everything it created.
$traces = @(
  (Join-Path $HOME ".local\bin\acemusic.exe"),
  (Join-Path $HOME ".local\share\acemusic"),
  (Join-Path $env:LOCALAPPDATA "acemusic"),
  (Join-Path $env:LOCALAPPDATA "ACE Music")
)
$found = @($traces | Where-Object { Test-Path -LiteralPath $_ })
if ($found.Count -eq 0) { Good "no earlier ACE Music installation on this machine" }
else { foreach ($f in $found) { Warn ("existing: " + $f) } }

# 3. Disk. 13 GB of weights, 6-9 GB of CUDA wheels, plus output and cache.
$drive = (Split-Path -Qualifier $Root)
$free = (Get-PSDrive -Name $drive.TrimEnd(":")).Free
Say ("  free on " + $drive + "  " + [math]::Round($free / 1GB, 1) + " GB")
if ($free -gt 45GB) { Good "disk is enough (45 GB reserved for the stand)" } else { Bad "less than 45 GB free on the stand drive" }
$cFree = (Get-PSDrive -Name "C").Free
Say ("  free on C:  " + [math]::Round($cFree / 1GB, 1) + " GB (kept out of the way by the redirects above)")

# 4. GPU. Flash needs 8 GB at least; the Workshop dispatcher owns the heavy slot.
$smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($smi) {
  $gpu = & nvidia-smi --query-gpu=name,memory.total,memory.free,driver_version --format=csv,noheader
  Say ("  gpu         " + $gpu)
  $freeMiB = [int](($gpu -split ",")[2] -replace "[^0-9]", "")
  if ($freeMiB -ge 9000) { Good ("free VRAM " + $freeMiB + " MiB") }
  else { Warn ("only " + $freeMiB + " MiB VRAM free now - the run needs a heavy lease from the dispatcher") }
} else { Bad "nvidia-smi not found" }

# 5. Toolchain. The release program is prebuilt, so Rust is not needed; uv builds
#    the Python environment, ffmpeg decodes uploads, Chrome renders the music video.
$needed = @{ "uv" = "uv --version"; "python" = "python --version"; "ffmpeg" = "ffmpeg -version"; "git" = "git --version" }
foreach ($name in $needed.Keys) {
  $cmd = Get-Command $name -ErrorAction SilentlyContinue
  if ($cmd) { Good ($name + " -> " + $cmd.Source) } else { Bad ($name + " not found on PATH") }
}
$browsers = @(
  "C:\Program Files\Google\Chrome\Application\chrome.exe",
  "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
  "C:\Program Files\Microsoft\Edge\Application\msedge.exe"
)
$browser = @($browsers | Where-Object { Test-Path -LiteralPath $_ }) | Select-Object -First 1
if ($browser) { Good ("headless renderer for the music video: " + $browser) }
else { Bad "no Chrome/Edge/Chromium/Brave - `acemusic video` cannot render an MP4 without a window" }

Head "Download ledger (measured from the release and Hugging Face, 27.12.2026)"
Say "  program   acemusic-windows-amd64.zip            6.91 MiB   Apache-2.0 (code)"
Say "  program   acemusic-windows-amd64.zip.sha256     checked by install.ps1"
Say "  python    uv --extra vllm (CPython 3.13, torch cu13, vLLM, triton-windows,"
Say "            flash-linear-attention)              6-9 GB     wheel licenses, mostly BSD/Apache"
Say "  weights   lm/model.safetensors                  3716.4 MiB ACE Music v1 Flash Community License"
Say "  weights   dit/weights.safetensors               5603.8 MiB same"
Say "  weights   decoder/weights.safetensors            690.8 MiB same"
Say "  weights   lm-int8/model.safetensors             2489.1 MiB same (precision the 16 GB tier loads)"
Say "  weights   drafter/model.safetensors             2968.4 MiB same - SKIPPED (issue #187)"
Say "  optional  audio.cpp engine + htdemucs           ~0.3 GB    Apache-2.0 engine, MIT weights (stems)"
Say "  total                                           about 10-13 GB of weights, 17-22 GB on disk"
Say "  money     0 RUB - no paid API in this plan; online video providers are out of scope"

if (-not $Approved) {
  Head "Result"
  if ($script:Failures -eq 0) { Say "  DRY RUN complete - the machine is ready. Nothing was downloaded or created." }
  else { Say ("  DRY RUN complete with " + $script:Failures + " blocking problem(s). Nothing was downloaded or created.") }
  Say "  Stage 2 needs the owner's answer. Then: -Approved -Release v0.4.1 [-WeightsApproved]"
  exit ([int]($script:Failures -gt 0))
}

# ---------------------------------------------------------------------------
# Below this line only runs with -Approved, i.e. after the owner's answer.
# ---------------------------------------------------------------------------

if ($script:Failures -gt 0) { Stop-Install "preflight found blocking problems; fix them before installing" }
if ([string]::IsNullOrWhiteSpace($Release)) {
  Stop-Install "-Approved needs an explicit -Release tag (for example -Release v0.4.1). The trial pins one revision."
}

Head ("Installing the program from " + $Release)
foreach ($dir in @($Root, $Bin, $Models, $Songs, $Cache, $Artifacts, $Staging)) {
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
}

$env:ACEMUSIC_INSTALL_DIR  = $Bin
$env:UV_CACHE_DIR          = Join-Path $Cache "uv"
$env:UV_PYTHON_INSTALL_DIR = Join-Path $Cache "python"
$env:HF_HOME               = Join-Path $Cache "hf"
$env:ACEMUSIC_HOST         = "http://127.0.0.1:" + $Port

$base = "https://github.com/$Repository/releases/download/$Release"
foreach ($file in @("install.ps1", "acemusic-windows-amd64.zip", "acemusic-windows-amd64.zip.sha256")) {
  $target = Join-Path $Staging $file
  Say ("  fetching " + $file)
  Invoke-WebRequest -UseBasicParsing -Uri ($base + "/" + $file) -OutFile $target
}

$archive  = Join-Path $Staging "acemusic-windows-amd64.zip"
$expected = ((Get-Content -LiteralPath ($archive + ".sha256") -TotalCount 1) -split "\s+")[0]
$actual   = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash
if ($expected -ne $actual) { Stop-Install ("checksum mismatch: expected " + $expected + ", got " + $actual) }
Good ("archive checksum verified: " + $actual)
Set-Content -LiteralPath (Join-Path $Artifacts "program-sha256.txt") -Value ($Release + " " + $actual) -Encoding ascii

& (Join-Path $Staging "install.ps1") -Archive $archive -Prefix $Bin
$acemusic = Join-Path $Bin "acemusic.exe"
if (-not (Test-Path -LiteralPath $acemusic)) { Stop-Install "acemusic.exe did not appear in the stand" }

Head "What the program sees"
& $acemusic --version | Tee-Object -FilePath (Join-Path $Artifacts "version.txt")
& $acemusic hardware  | Tee-Object -FilePath (Join-Path $Artifacts "hardware.txt")

if (-not $WeightsApproved) {
  Head "Result"
  Say "  The program is installed in the stand. The Python environment and the weights"
  Say "  (10-13 GB) were NOT fetched: that needs -WeightsApproved as well."
  exit 0
}

Head "Python inference environment (uv)"
& $acemusic setup 2>&1 | Tee-Object -FilePath (Join-Path $Artifacts "setup.log")
if ($LASTEXITCODE -ne 0) { Stop-Install "acemusic setup failed; see artifacts\setup.log" }

# The DiT's gated delta rule needs flash-linear-attention, which the official
# Windows/NVIDIA recipe does not pull (issue #111). Without it the DiT falls back
# to the slow PyTorch path, and that fallback is one of the configurations the
# reported vocal artifacts track with - so the stand records which path it got
# and the run script judges the audio twice, with and without the package.
& $acemusic hardware --json 2>&1 | Tee-Object -FilePath (Join-Path $Artifacts "hardware.json") | Out-Null
Say "  recorded hardware.json; audio.log is checked for 'falling back' during the run"

Head "Model ledger (dry run first, then the real download)"
& $acemusic download --models $Models --dry-run --json 2>&1 |
  Tee-Object -FilePath (Join-Path $Artifacts "download-dry-run.json")
& $acemusic download --models $Models 2>&1 |
  Tee-Object -FilePath (Join-Path $Artifacts "download.log")
if ($LASTEXITCODE -ne 0) { Stop-Install "acemusic download failed; see artifacts\download.log" }

Get-ChildItem -LiteralPath $Models -Recurse -File |
  Select-Object FullName, Length |
  Export-Csv -LiteralPath (Join-Path $Artifacts "models-inventory.csv") -NoTypeInformation -Encoding ascii

Head "Result"
Good "program, environment and weights are in the stand"
Say  ("  next: .\stand-run.ps1 -Root " + $Root + " -Port " + $Port)
exit 0
