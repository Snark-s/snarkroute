<#
    Isolated stand for Ultimate Music Studio 6.1.0 - trial run (plan steps 4-9).

    Runs only after the owner says yes and stand-install.ps1 -Approved has finished.
    Every heavy step takes a GPU lease from the task dispatcher first; the lease is
    released in finally. Nothing is written outside the stand folder, the stand is not
    registered in the Workshop, and the production Studio 5.5 must be closed.
    Run with pwsh 7.

    Examples:
      pwsh -File stand-run.ps1 -What mcp
      pwsh -File stand-run.ps1 -What generate
      pwsh -File stand-run.ps1 -What soak -LongRunMinutes 60
      pwsh -File stand-run.ps1 -What cleanup
#>
[CmdletBinding()]
param(
    [ValidateSet('all', 'mcp', 'generate', 'telemetry', 'soak', 'cleanup')]
    [string]$What = 'all',
    [string]$StandRoot = 'I:\Stands\ums-6.1.0',
    [int]$Port = 8791,
    [int]$LongRunMinutes = 60,
    [int]$VramMiB = 13000,
    [string]$OpsUrl = 'http://127.0.0.1:4317',
    [string]$TelemetryHost = 'studio-hub.timoncool.workers.dev'
)

$ErrorActionPreference = 'Stop'
$app = Join-Path $StandRoot 'app'
$artifacts = Join-Path $StandRoot 'artifacts'
if (-not (Test-Path $artifacts)) { New-Item -ItemType Directory -Path $artifacts -Force | Out-Null }
$runLog = Join-Path $artifacts ('run-{0}.log' -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
function Say([string]$text) { $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $text; Add-Content -Path $runLog -Value $line -Encoding utf8; Write-Information $line -InformationAction Continue }

$token = $env:SNARKROUTE_AGENT_TOKEN
if (-not $token) { throw 'SNARKROUTE_AGENT_TOKEN is not set: a heavy run needs a dispatcher lease, and the lease needs the agent token.' }
$opsHeaders = @{ 'x-snarkroute-agent-token' = $token; 'content-type' = 'application/json' }

# --- GPU lease: never grab the card out of turn ----------------------------------------
function New-Lease([string]$purpose) {
    $body = @{ class = 'heavy'; vramMiB = $VramMiB; ramMiB = 8000; purpose = $purpose; runtimeId = 'ums_trial_stand'; ttlMinutes = 30 } | ConvertTo-Json
    $answer = Invoke-RestMethod -Uri "$OpsUrl/api/agent-ops/leases" -Method Post -Headers $opsHeaders -Body $body
    if (-not $answer.granted) { throw "Dispatcher refused the lease: $($answer.reason) (waitFor=$($answer.waitFor)). Do not start the engine." }
    Say "lease granted: $($answer.lease.id)"
    return $answer.lease.id
}
function Remove-Lease([string]$id) {
    if (-not $id) { return }
    try { Invoke-RestMethod -Uri "$OpsUrl/api/agent-ops/leases/$id" -Method Delete -Headers $opsHeaders | Out-Null; Say "lease released: $id" }
    catch { Say "lease release failed: $($_.Exception.Message)" }
}
function Send-Heartbeat([string]$id) { try { Invoke-RestMethod -Uri "$OpsUrl/api/agent-ops/leases/$id/heartbeat" -Method Post -Headers $opsHeaders | Out-Null } catch { Say "heartbeat failed: $($_.Exception.Message)" } }

# --- Studio process ---------------------------------------------------------------------
function Start-Studio {
    $exe = Get-ChildItem -Path $app -Filter '*.exe' -Recurse -Depth 1 | Select-Object -First 1
    if (-not $exe) { throw "No executable found in $app. Run stand-install.ps1 -Approved first." }
    $busy = Get-Process -Name 'YuE2-Studio', 'audiocpp_server' -ErrorAction SilentlyContinue
    if ($busy) { throw "A Studio process is already running ($($busy.Name -join ', ')): close the production 5.5 before the stand starts." }
    # Telemetry off for the whole process tree; the switch is checked separately by -What telemetry.
    $env:DO_NOT_TRACK = '1'
    $env:YUE2_DISABLE_TELEMETRY = '1'
    Say "starting $($exe.FullName) with DO_NOT_TRACK=1"
    $process = Start-Process -FilePath $exe.FullName -PassThru
    $deadline = (Get-Date).AddMinutes(5)
    do {
        Start-Sleep -Seconds 3
        $health = try { Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 3 } catch { $null }
    } while (-not $health -and (Get-Date) -lt $deadline)
    if (-not $health) { throw "Studio did not answer http://127.0.0.1:$Port/health in 5 minutes." }
    Say "health: $($health | ConvertTo-Json -Compress)"
    $health | ConvertTo-Json -Depth 6 | Set-Content -Path (Join-Path $artifacts 'health.json') -Encoding utf8
    return $process
}
function Stop-Studio {
    Get-Process -Name 'YuE2-Studio', 'audiocpp_server' -ErrorAction SilentlyContinue | ForEach-Object { Say "stopping $($_.Name) ($($_.Id))"; Stop-Process -Id $_.Id -Force -Confirm:$false }
    Start-Sleep -Seconds 3
    $still = Test-NetConnection -ComputerName 127.0.0.1 -Port $Port -InformationLevel Quiet -WarningAction SilentlyContinue
    Say "port $Port after stop: $(if ($still) { 'STILL OPEN' } else { 'closed' })"
}

# --- MCP over the studio's own endpoint (plan step 6) ------------------------------------
$script:mcpId = 0
function Invoke-Mcp([string]$method, $params) {
    $script:mcpId += 1
    $body = @{ jsonrpc = '2.0'; id = $script:mcpId; method = $method } + (if ($params) { @{ params = $params } } else { @{} }) | ConvertTo-Json -Depth 8
    $answer = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/mcp" -Method Post -ContentType 'application/json' -Headers @{ accept = 'application/json, text/event-stream' } -Body $body -TimeoutSec 120
    if ($answer.error) { throw "MCP $method failed: $($answer.error | ConvertTo-Json -Compress)" }
    return $answer.result
}
function Test-Mcp {
    Invoke-Mcp -method 'initialize' -params @{ protocolVersion = '2025-06-18'; capabilities = @{}; clientInfo = @{ name = 'ums-trial-stand'; version = '1' } } | Out-Null
    $tools = Invoke-Mcp -method 'tools/list' -params @{}
    $names = @($tools.tools | ForEach-Object { $_.name })
    Say "mcp tools: $($names.Count)"
    $names | Set-Content -Path (Join-Path $artifacts 'mcp-tools.txt') -Encoding utf8
    $probe = @('studio_status', 'song_create', 'music_recipe_compose') | Where-Object { $names -contains $_ }
    if (-not $probe) { throw "Neither studio_status, song_create nor music_recipe_compose is exposed; see mcp-tools.txt." }
    $status = Invoke-Mcp -method 'tools/call' -params @{ name = $probe[0]; arguments = @{} }
    $status | ConvertTo-Json -Depth 8 | Set-Content -Path (Join-Path $artifacts 'mcp-call.json') -Encoding utf8
    Say "mcp call ok: $($probe[0])"
}

# --- Generation (plan steps 4-5) ---------------------------------------------------------
# Four scenes of the Workshop: three instrumental, one vocal. Lyrics and styles stay here so
# the run is reproducible; the lengths cover the README's 3-minute benchmark case.
$scenes = @(
    @{ id = 'fulldome-opening'; seconds = 60; instrumental = $true; style = 'ambient drone, slow swell, wide stereo, no percussion, fulldome planetarium opening' },
    @{ id = 'city-as-game'; seconds = 180; instrumental = $true; style = 'minimal electronic, pulsing arpeggio, playful, light percussion, documentary about a city as a game' },
    @{ id = 'night-walk'; seconds = 180; instrumental = $true; style = 'dark cinematic, low strings, sparse piano, tension, experimental short film' },
    @{ id = 'lullaby-test'; seconds = 120; instrumental = $false; style = 'quiet acoustic lullaby, female voice, guitar, intimate close recording'; lyrics = "[verse]`nsleep now, the city is folding its light`nthe last tram carries the day away" }
)
function Invoke-Generation($scene) {
    $arguments = @{ style = $scene.style; duration = $scene.seconds; instrumental = [bool]$scene.instrumental }
    if ($scene.lyrics) { $arguments.lyrics = $scene.lyrics }
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $created = Invoke-Mcp -method 'tools/call' -params @{ name = 'song_create'; arguments = $arguments }
    $jobId = ($created | ConvertTo-Json -Depth 8 | Select-String -Pattern '"job_id"\s*:\s*"([^"]+)"').Matches.Groups[1].Value
    if ($jobId) { Invoke-Mcp -method 'tools/call' -params @{ name = 'studio_wait'; arguments = @{ job_id = $jobId } } | Out-Null }
    $watch.Stop()
    Say ("scene {0}: {1} s of audio in {2} s wall clock" -f $scene.id, $scene.seconds, [math]::Round($watch.Elapsed.TotalSeconds, 1))
    return [pscustomobject]@{ scene = $scene.id; audioSeconds = $scene.seconds; wallSeconds = [math]::Round($watch.Elapsed.TotalSeconds, 1); instrumental = [bool]$scene.instrumental; jobId = $jobId; result = $created }
}

# --- Telemetry (plan step 7) --------------------------------------------------------------
function Test-Telemetry {
    $hub = Join-Path $app 'data\studio-hub.json'
    $before = if (Test-Path $hub) { Get-Content -Path $hub -Raw } else { '(no studio-hub.json yet)' }
    $resolved = try { (Resolve-DnsName -Name $TelemetryHost -ErrorAction Stop).IPAddress } catch { @() }
    $connections = Get-NetTCPConnection -State Established -ErrorAction SilentlyContinue |
        Where-Object { $resolved -contains $_.RemoteAddress } |
        Select-Object RemoteAddress, RemotePort, OwningProcess
    $report = [pscustomobject]@{
        doNotTrack          = $env:DO_NOT_TRACK
        telemetryHost       = $TelemetryHost
        telemetryHostIPs    = $resolved
        establishedToHost   = $connections
        studioHubJson       = $before
        checkedAt           = (Get-Date).ToString('o')
    }
    $report | ConvertTo-Json -Depth 8 | Set-Content -Path (Join-Path $artifacts 'telemetry.json') -Encoding utf8
    Say ("telemetry: connections to {0} = {1}; studio-hub.json captured" -f $TelemetryHost, @($connections).Count)
    if (@($connections).Count -gt 0) { Say 'TELEMETRY STILL LEAVING: the switch does not hold - record this as a failed criterion.' }
}

# --- Soak test for issue #801 (plan step 9) -------------------------------------------------
function Invoke-Soak([string]$leaseId) {
    $samples = Join-Path $artifacts 'gpu-samples.csv'
    'timestamp,utilizationPercent,usedMiB,note' | Set-Content -Path $samples -Encoding utf8
    $deadline = (Get-Date).AddMinutes($LongRunMinutes)
    $round = 0
    while ((Get-Date) -lt $deadline) {
        $round += 1
        Send-Heartbeat $leaseId
        $scene = $scenes[($round - 1) % $scenes.Count]
        $note = "round $round scene $($scene.id)"
        try { Invoke-Generation $scene | Out-Null } catch { $note = "round $round FAILED: $($_.Exception.Message)"; Say $note }
        $gpu = (& nvidia-smi --query-gpu=utilization.gpu,memory.used --format=csv,noheader,nounits) 2>$null
        $parts = if ($gpu) { ($gpu -split ',').Trim() } else { @('', '') }
        Add-Content -Path $samples -Value ("{0},{1},{2},{3}" -f (Get-Date).ToString('o'), $parts[0], $parts[1], $note) -Encoding utf8
        $alive = try { Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 10 } catch { $null }
        if (-not $alive) { Say "HANG SUSPECTED after ${note}: /health stopped answering while the process is alive. Capturing state and stopping."; break }
    }
    Say "soak finished after $round rounds; samples: $samples"
}

# --- Cleanup (the plan's cleanup section) ----------------------------------------------------
function Invoke-Cleanup {
    Stop-Studio
    $hub = Join-Path $app 'data\studio-hub.json'
    if (Test-Path $hub) { Say 'removing telemetry install id with the stand data'; }
    if (Test-Path $StandRoot) {
        Copy-Item -Path $artifacts -Destination (Join-Path $PSScriptRoot 'artifacts') -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -Path $StandRoot -Recurse -Force -Confirm:$false
        Say "stand removed: $StandRoot (artifacts copied next to this script)"
    }
    $still = Test-NetConnection -ComputerName 127.0.0.1 -Port $Port -InformationLevel Quiet -WarningAction SilentlyContinue
    Say "port $Port after cleanup: $(if ($still) { 'STILL OPEN - investigate' } else { 'closed' })"
}

$leaseId = $null
try {
    switch ($What) {
        'cleanup' { Invoke-Cleanup; break }
        'telemetry' { Test-Telemetry; break }
        default {
            $leaseId = New-Lease "UMS 6.1.0 trial stand: $What"
            $null = Start-Studio
            if ($What -in @('all', 'mcp')) { Test-Mcp }
            if ($What -in @('all', 'generate')) {
                $metrics = foreach ($scene in $scenes) { Send-Heartbeat $leaseId; Invoke-Generation $scene }
                $metrics | ConvertTo-Json -Depth 8 | Set-Content -Path (Join-Path $artifacts 'metrics.json') -Encoding utf8
                Say "metrics written: $artifacts\metrics.json"
            }
            if ($What -in @('all')) { Test-Telemetry }
            if ($What -in @('all', 'soak')) { Invoke-Soak $leaseId }
            Stop-Studio
        }
    }
}
finally {
    Remove-Lease $leaseId
    Say "log: $runLog"
}
