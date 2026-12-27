<#
    Isolated stand for Ultimate Music Studio (ex YuE2-Studio) 6.1.0 - installer.

    Stage 1 (default): prints the plan, checks the host, downloads NOTHING.
    Stage 2 (-Approved): downloads the portable build and one weight set, verifies
    SHA-256, unpacks into the stand folder, forces portable mode and telemetry off.

    The stand never touches the Workshop: it installs into its own folder, keeps its
    own data directory, and is not registered in service-endpoints.json or the catalog.
    Run with pwsh 7 (PowerShell 5.1 misreads UTF-8 files in this repository).

    Examples:
      pwsh -File stand-install.ps1
      pwsh -File stand-install.ps1 -Approved -AppUrl <url> -AppSha256 <hash> -WeightsUrl <url> -WeightsSha256 <hash>
#>
[CmdletBinding()]
param(
    [string]$StandRoot = 'I:\Stands\ums-6.1.0',
    [switch]$Approved,
    [string]$AppUrl,
    [string]$AppSha256,
    [string]$WeightsUrl,
    [string]$WeightsSha256,
    [int]$MinFreeGb = 25,
    [string]$ProductionStudio = 'Y:\Приложения\YuE2-Studio'
)

$ErrorActionPreference = 'Stop'
$log = [System.Collections.Generic.List[string]]::new()
function Say([string]$text) { $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $text; $log.Add($line); Write-Information $line -InformationAction Continue }

Say "stand root: $StandRoot"
Say "production studio (must stay untouched): $ProductionStudio"

# --- Host checks: the stand must not collide with the installed Studio 5.5 -------------
$busy = Get-Process -Name 'YuE2-Studio', 'audiocpp_server', 'Ultimate Music Studio' -ErrorAction SilentlyContinue
if ($busy) { throw "Studio 5.5 (or its engine) is running: $($busy.Name -join ', '). Close it: one GPU, one port 8791, two versions cannot run together." }

$portBusy = Test-NetConnection -ComputerName 127.0.0.1 -Port 8791 -InformationLevel Quiet -WarningAction SilentlyContinue
if ($portBusy) { throw 'Port 8791 is already answering: the production Studio or another service holds it. Stop it before the stand starts.' }
Say 'port 8791 free, no Studio process running'

$driveLetter = (Split-Path -Qualifier $StandRoot).TrimEnd(':')
$drive = Get-PSDrive -Name $driveLetter
$freeGb = [math]::Round($drive.Free / 1GB, 1)
Say "free disk on ${driveLetter}: $freeGb GB (need >= $MinFreeGb GB)"
if ($freeGb -lt $MinFreeGb) { throw "Not enough free disk on ${driveLetter}: $freeGb GB." }

$gpu = (& nvidia-smi --query-gpu=name,memory.total,memory.free --format=csv,noheader) 2>$null
if ($gpu) { Say "gpu: $gpu" } else { Say 'gpu: nvidia-smi unavailable (Vulkan/CPU path only)' }

if (-not $Approved) {
    Say 'DRY RUN: no download, no install. What stage 2 would do:'
    Say "  1. mkdir $StandRoot\{app,downloads,artifacts}"
    Say '  2. download the 6.1.0 portable archive from the release page into downloads\'
    Say '  3. download one weight set (yue2 Q5_K_M, about 4 GB) into downloads\'
    Say '  4. verify SHA-256 of both against the values published in the repository'
    Say '  5. expand the archive into app\, create app\portable.flag so data stays in the stand'
    Say '  6. write app\data\studio-hub.json with telemetry=false and set DO_NOT_TRACK=1 for every run'
    Say '  7. copy the weight file into app\data\models\yue2-cpp\'
    Say 'Nothing was downloaded or installed. Re-run with -Approved after the owner says yes.'
    return
}

foreach ($name in @($AppUrl, $AppSha256, $WeightsUrl, $WeightsSha256)) {
    if ([string]::IsNullOrWhiteSpace($name)) { throw 'Fail-closed: -AppUrl, -AppSha256, -WeightsUrl and -WeightsSha256 are all required. Take them from the 6.1.0 release page and the weight card; never install an unverified binary.' }
}

$app = Join-Path $StandRoot 'app'
$downloads = Join-Path $StandRoot 'downloads'
$artifacts = Join-Path $StandRoot 'artifacts'
foreach ($dir in @($StandRoot, $app, $downloads, $artifacts)) { if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null } }

function Get-Verified([string]$url, [string]$sha256, [string]$fileName) {
    $target = Join-Path $downloads $fileName
    if (-not (Test-Path $target)) {
        Say "downloading $url"
        Invoke-WebRequest -Uri $url -OutFile $target -UseBasicParsing
    }
    $actual = (Get-FileHash -Path $target -Algorithm SHA256).Hash
    if ($actual -ne $sha256.ToUpperInvariant()) { throw "SHA-256 mismatch for ${fileName}: expected $sha256, got $actual. File kept for inspection, not installed." }
    Say "sha256 ok: $fileName"
    return $target
}

$appFile = Get-Verified -url $AppUrl -sha256 $AppSha256 -fileName ([IO.Path]::GetFileName(([uri]$AppUrl).AbsolutePath))
$weightsFile = Get-Verified -url $WeightsUrl -sha256 $WeightsSha256 -fileName ([IO.Path]::GetFileName(([uri]$WeightsUrl).AbsolutePath))

if ($appFile -like '*.zip') { Expand-Archive -Path $appFile -DestinationPath $app -Force }
else { Say "not a zip archive: run the installer manually and point it at $app (portable layout)"; Start-Process -FilePath $appFile -Wait }

New-Item -ItemType File -Path (Join-Path $app 'portable.flag') -Force | Out-Null
$dataDir = Join-Path $app 'data'
$modelsDir = Join-Path $dataDir 'models\yue2-cpp'
foreach ($dir in @($dataDir, $modelsDir)) { if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null } }
Copy-Item -Path $weightsFile -Destination $modelsDir -Force

# Telemetry off before the first launch: the installed 5.5 shows that studio-hub.json
# keeps telemetry=true and an install id by default, and reports to studio-hub.timoncool.workers.dev.
@{ install = ''; telemetry = $false; acknowledged = $true } | ConvertTo-Json | Set-Content -Path (Join-Path $dataDir 'studio-hub.json') -Encoding utf8
Say 'telemetry disabled in the stand studio-hub.json (DO_NOT_TRACK=1 is also set by stand-run.ps1)'

$log | Set-Content -Path (Join-Path $artifacts 'install.log') -Encoding utf8
Say "install finished; log: $artifacts\install.log"
