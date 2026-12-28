# ACE Music V1 Flash trial stand - run the check plan (ASCII only, pwsh 7).
#
#   .\stand-run.ps1 -What preflight   # default: checks only, service not started
#   .\stand-run.ps1 -What service     # lease + service start + /api/identity, /api/info
#   .\stand-run.ps1 -What songs       # three songs: CLI, HTTP API, retake, ABC score
#   .\stand-run.ps1 -What studio      # stems, artwork, music video (MP4, auto themes)
#   .\stand-run.ps1 -What issues      # reproduce #111, #187, #293, #306 on this machine
#   .\stand-run.ps1 -What adapter     # the provider adapter prototype against the service
#   .\stand-run.ps1 -What all         # service -> songs -> studio -> issues -> adapter
#   .\stand-run.ps1 -What cleanup     # delete the stand, prove the port is closed
#
# Every heavy step takes a GPU lease from the Workshop dispatcher first
# (POST /api/agent-ops/leases) and releases it in finally. Nothing starts without
# a granted lease: R-03 keeps the card for the owner while he is at the computer.
# No Workshop file is written; every artifact goes to <Root>\artifacts.

[CmdletBinding()]
param(
  [ValidateSet("preflight", "service", "songs", "studio", "issues", "adapter", "all", "cleanup")]
  [string]$What = "preflight",
  [string]$Root = "I:\Stands\ace-music-v1-flash",
  [int]$Port = 23765,
  [int]$VramMiB = 9000,
  [string]$Api = "http://127.0.0.1:4317",
  [string]$Token = $env:SNARKROUTE_AGENT_TOKEN
)

$ErrorActionPreference = "Stop"

$Bin       = Join-Path $Root "bin"
$Models    = Join-Path $Root "models"
$Songs     = Join-Path $Root "songs"
$Artifacts = Join-Path $Root "artifacts"
$Acemusic  = Join-Path $Bin "acemusic.exe"
$Ace       = "http://127.0.0.1:" + $Port

$env:ACEMUSIC_HOST = $Ace

function Head([string]$text) { Write-Host ""; Write-Host ("== " + $text + " ==") }
function Say([string]$text) { Write-Host ("  " + $text) }
function Good([string]$text) { Write-Host ("  OK    " + $text) }
function Bad([string]$text) { Write-Host ("  FAIL  " + $text) }

function Save([string]$name, $value) {
  New-Item -ItemType Directory -Force -Path $Artifacts | Out-Null
  $path = Join-Path $Artifacts $name
  if ($value -is [string]) { Set-Content -LiteralPath $path -Value $value -Encoding utf8 }
  else { Set-Content -LiteralPath $path -Value ($value | ConvertTo-Json -Depth 12) -Encoding utf8 }
  Say ("saved " + $name)
}

function Ace-Get([string]$path) {
  # The service answers only a loopback Host and refuses a POST from a foreign
  # Origin; curl and Invoke-RestMethod send a loopback Host by themselves.
  return Invoke-RestMethod -Method Get -Uri ($Ace + $path) -TimeoutSec 120
}
function Ace-Post([string]$path, $body) {
  $json = if ($null -eq $body) { "{}" } else { $body | ConvertTo-Json -Depth 8 -Compress }
  return Invoke-RestMethod -Method Post -Uri ($Ace + $path) -Body $json -ContentType "application/json" -TimeoutSec 300
}

# --- Workshop dispatcher: the heavy GPU slot -------------------------------

function Acquire-Lease([string]$purpose) {
  if (-not $Token) { throw "SNARKROUTE_AGENT_TOKEN is not set; a heavy lease cannot be requested" }
  $headers = @{ "x-snarkroute-agent-token" = $Token; "content-type" = "application/json" }
  $probe = Invoke-RestMethod -Method Post -Uri ($Api + "/api/agent-ops/admission") -Headers $headers `
    -Body (@{ class = "heavy"; vramMiB = $VramMiB } | ConvertTo-Json -Compress) -TimeoutSec 60
  Save "admission.json" $probe
  if (-not $probe.granted) { throw ("the dispatcher refuses heavy work now: " + $probe.reason) }
  $lease = Invoke-RestMethod -Method Post -Uri ($Api + "/api/agent-ops/leases") -Headers $headers `
    -Body (@{ class = "heavy"; vramMiB = $VramMiB; purpose = $purpose } | ConvertTo-Json -Compress) -TimeoutSec 60
  Save "lease.json" $lease
  Good ("heavy lease " + $lease.id + " for " + $VramMiB + " MiB")
  return $lease
}

function Release-Lease($lease) {
  if (-not $lease) { return }
  $headers = @{ "x-snarkroute-agent-token" = $Token }
  try {
    Invoke-RestMethod -Method Delete -Uri ($Api + "/api/agent-ops/leases/" + $lease.id) -Headers $headers -TimeoutSec 60 | Out-Null
    Good ("lease " + $lease.id + " released")
  } catch { Bad ("could not release lease " + $lease.id + ": " + $_.Exception.Message) }
}

# --- Steps ------------------------------------------------------------------

function Step-Preflight {
  Head "Preflight"
  if (Test-Path -LiteralPath $Acemusic) { Good ("program: " + $Acemusic) } else { Bad ("not installed: " + $Acemusic) }
  if (Test-Path -LiteralPath $Models) {
    $size = (Get-ChildItem -LiteralPath $Models -Recurse -File | Measure-Object Length -Sum).Sum
    Good ("models: " + [math]::Round($size / 1GB, 2) + " GB in " + $Models)
  } else { Bad ("no models directory: " + $Models) }
  $listen = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
  Say ("port " + $Port + ": " + $(if ($listen.Count -gt 0) { "listening" } else { "free" }))
  if ($Token) {
    $headers = @{ "x-snarkroute-agent-token" = $Token; "content-type" = "application/json" }
    $probe = Invoke-RestMethod -Method Post -Uri ($Api + "/api/agent-ops/admission") -Headers $headers `
      -Body (@{ class = "heavy"; vramMiB = $VramMiB } | ConvertTo-Json -Compress) -TimeoutSec 60
    Say ("dispatcher would grant a heavy lease: " + $probe.granted + " " + $probe.reason)
  } else { Say "SNARKROUTE_AGENT_TOKEN not set - admission not checked" }
}

function Step-Service($lease) {
  Head "Service"
  # --port pins the address: without it the service takes the first free port from
  # 23765 up to 23784 and the adapter would have to discover it every time.
  $log = Join-Path $Artifacts "service-start.log"
  New-Item -ItemType Directory -Force -Path $Artifacts | Out-Null
  $started = Get-Date
  & $Acemusic service start --models $Models --out $Songs --port $Port *>&1 | Tee-Object -FilePath $log
  if ($LASTEXITCODE -ne 0) { throw "acemusic service start failed; see artifacts\service-start.log" }

  $identity = Ace-Get "/api/identity"
  Save "identity.json" $identity
  if ($identity.service -ne "acemusic") { throw ("unexpected service identity: " + $identity.service) }
  Good ("identity: " + $identity.service + " " + $identity.version + " build " + $identity.build)

  $deadline = (Get-Date).AddMinutes(15)
  do {
    $info = Ace-Get "/api/info"
    Start-Sleep -Seconds 5
  } while ($info.readiness -ne "ready" -and (Get-Date) -lt $deadline)
  Save "info.json" $info
  Save "startup.json" (Ace-Get "/api/startup")
  Save "launch.json" (Ace-Get "/api/launch")
  if ($info.readiness -ne "ready") { throw ("the service did not become ready: " + $info.readiness) }
  Good ("ready in " + [math]::Round(((Get-Date) - $started).TotalSeconds, 1) + " s; lm " + $info.lm_backend +
        " " + $info.flash_precision + ", audio " + $info.audio_backend + " on " + $info.audio_device)
}

function Step-Songs {
  Head "Songs"
  # Three scenes of the Workshop, one of them with vocals so the artifacts
  # reported in issue #111 can be judged on this configuration.
  $scenes = @(
    @{ name = "fulldome-opening"; caption = "Slow fulldome opening, deep drones, glass bells, no vocals"; duration = 60; lyrics = "" },
    @{ name = "city-as-a-game";   caption = "Playful electronic march, toy percussion, bright synths";    duration = 180; lyrics = "" },
    @{ name = "lullaby-vocal";    caption = "Quiet lullaby, female voice, upright piano, soft brushes";    duration = 120;
       lyrics = "[verse]`nThe city folds its paper wings`nand counts the lights it cannot keep" }
  )
  $metrics = @()

  foreach ($scene in $scenes) {
    Say ("generating " + $scene.name)
    $body = @{ caption = $scene.caption; duration = $scene.duration; seed = 20261227 }
    if ($scene.lyrics) { $body.lyrics = $scene.lyrics }

    $t0 = Get-Date
    $song = Ace-Post "/api/sessions" $body
    $firstAudio = $null
    $seen = 0
    do {
      $page = Ace-Get ("/api/sessions/" + $song.id + "/events?since=" + $seen)
      foreach ($event in $page.events) {
        $seen = $event.seq
        if (-not $firstAudio -and $event.event -eq "audio") { $firstAudio = ((Get-Date) - $t0).TotalSeconds }
      }
      if ($page.status -in @("complete", "stopped", "failed", "paused")) { break }
      Start-Sleep -Seconds 1
    } while ($true)
    $total = ((Get-Date) - $t0).TotalSeconds

    if ($page.status -ne "complete") { Bad ($scene.name + ": status " + $page.status) }
    else { Good ($scene.name + ": complete, first audio " + [math]::Round($firstAudio, 1) + " s, whole " + [math]::Round($total, 1) + " s") }

    foreach ($format in @("flac", "mp3")) {
      $out = Join-Path $Artifacts ($scene.name + "." + $format)
      Invoke-WebRequest -UseBasicParsing -Uri ($Ace + "/api/sessions/" + $song.id + "/" + $format) -OutFile $out -TimeoutSec 600
      Good ($format + ": " + [math]::Round((Get-Item $out).Length / 1MB, 2) + " MB")
    }
    $metrics += [pscustomobject]@{
      scene = $scene.name; id = $song.id; status = $page.status
      duration_s = $scene.duration; first_audio_s = [math]::Round($firstAudio, 2)
      whole_song_s = [math]::Round($total, 2)
      real_time_factor = [math]::Round($total / $scene.duration, 3)
    }

    if ($scene.name -eq "lullaby-vocal" -and $page.status -eq "complete") {
      # The editable score and the retakes. `POST .../score` answers `source: song`
      # for a song made with a score and otherwise needs SheetSage2 (409), so the
      # score is asked for first and the answer is kept either way.
      try {
        $score = Ace-Post ("/api/sessions/" + $song.id + "/score") $null
        Save "abc-score.json" $score
        Good ("ABC score: source " + $score.source + ", " + $score.abc.Length + " characters")
        # Edit the score by hand (transpose the opening bars) and regenerate from it.
        $edited = $score.abc -replace "K:C", "K:G"
        $fork = Ace-Post ("/api/sessions/" + $song.id + "/retake") @{ abc_prefix = $edited; seed = 43 }
        Save "retake-abc.json" $fork
        Good ("retake from an edited score: " + $fork.id)
      } catch { Bad ("score or ABC retake: " + $_.Exception.Message) }
      try {
        # Rewrite only seconds 30-45 and keep the rest - the "retake a part" claim.
        $part = Ace-Post ("/api/sessions/" + $song.id + "/retake") @{ seconds = 30; until = 45; seed = 44 }
        Save "retake-part.json" $part
        Good ("retake of 30-45 s: " + $part.id)
      } catch { Bad ("partial retake: " + $_.Exception.Message) }
    }
  }

  # The CLI path as well, so both documented interfaces are covered.
  $cliOut = Join-Path $Artifacts "cli-piano.flac"
  & $Acemusic run "Warm jazz piano, brushed drums" -o $cliOut --json *>&1 |
    Tee-Object -FilePath (Join-Path $Artifacts "cli-run.json")

  $metrics | Export-Csv -LiteralPath (Join-Path $Artifacts "song-metrics.csv") -NoTypeInformation -Encoding utf8
  Say "reference, docs/RESULTS.md: RTX 3080 Ti 12 GB, vLLM INT4, 185 s song - first audio 6.9 s, whole song 52.1 s (factor 0.280)"
  $metrics | Format-Table | Out-String | Write-Host
}

function Step-Studio {
  Head "Studio: stems, artwork, music video"
  $library = Ace-Get "/api/sessions"
  $song = $library.sessions | Where-Object { $_.status -eq "complete" } | Select-Object -First 1
  if (-not $song) { throw "no finished song in the library" }

  # Stems (htdemucs, MIT weights through the Apache-2.0 audio.cpp engine).
  try {
    Ace-Post ("/api/sessions/" + $song.id + "/stems") @{ model = "htdemucs" } | Out-Null
    do { Start-Sleep -Seconds 5; $stems = Ace-Get ("/api/sessions/" + $song.id + "/stems") }
    while ($stems.status -eq "running")
    Save "stems.json" $stems
    Good ("stems: " + $stems.status + ", " + @($stems.stems).Count + " tracks")
  } catch { Bad ("stems: " + $_.Exception.Message) }

  # Artwork is optional for the acceptance criteria: it needs the sd.cpp engine and
  # an image model, which are a separate download and a separate license review.
  Say "artwork (sd.cpp) is left out unless the owner approves its extra download"

  # The music video. The page draws and encodes it; `acemusic video` renders it
  # without a window in Chrome/Edge/Chromium/Brave, so no hand work is involved.
  $mp4 = Join-Path $Artifacts "music-video.mp4"
  & $Acemusic video $song.id -o $mp4 *>&1 | Tee-Object -FilePath (Join-Path $Artifacts "video.log")
  if (Test-Path -LiteralPath $mp4) {
    Good ("music video: " + [math]::Round((Get-Item $mp4).Length / 1MB, 2) + " MB")
    & ffmpeg -hide_banner -i $mp4 2>&1 | Tee-Object -FilePath (Join-Path $Artifacts "music-video-ffprobe.txt") | Out-Null
  } else { Bad "no MP4 was produced" }
  & $Acemusic video --list *>&1 | Tee-Object -FilePath (Join-Path $Artifacts "video-themes.txt") | Out-Null
}

function Step-Issues {
  Head "Known issues on this machine"
  $log = Ace-Get "/api/logs?errors=1"
  Save "service-errors.json" $log

  # #111 - vocal artifacts that track with precision, streaming and LM backend.
  # The same vocal scene is rendered across the configurations the reporter used,
  # so the judgement is about this machine and not about his.
  $matrix = @(
    @{ label = "auto-streamed";  args = @() },
    @{ label = "int8-whole";     args = @("--precision", "int8", "--whole-song") },
    @{ label = "fp8-streamed";   args = @("--precision", "fp8") },
    @{ label = "staged-low-vram"; args = @("--staged") }
  )
  foreach ($case in $matrix) {
    $out = Join-Path $Artifacts ("issue111-" + $case.label + ".flac")
    Say ("rendering " + $case.label)
    & $Acemusic run "Quiet lullaby, female voice, upright piano" --lyrics "The city folds its paper wings" `
      -o $out @($case.args) *>&1 | Tee-Object -FilePath (Join-Path $Artifacts ("issue111-" + $case.label + ".log"))
  }
  Say "the four renders are judged by ear and the verdict written into the report"

  # #187 - the DSpark drafter crashing the vLLM warmup on a laptop card. The stand
  # installs no drafter, so this is checked only as a deliberate extra attempt.
  Say "#187: the drafter is not installed (--with-drafter was not used); listed as not reproduced here"
  # #293 - CUDA out of memory on an 8 GB card. This card has 16 GB; the low-memory
  # tier is exercised with --staged above instead.
  # #306 - ffmpeg/libcurl symbol error while decoding audio for SheetSage2 (Linux).
  Say ("#306: local ffmpeg is " + ((& ffmpeg -version | Select-Object -First 1)))
}

function Step-Adapter {
  Head "Provider adapter prototype"
  & node (Join-Path $PSScriptRoot "adapter-prototype.mjs") --port $Port --probe *>&1 |
    Tee-Object -FilePath (Join-Path $Artifacts "adapter-probe.log")
  if ($LASTEXITCODE -ne 0) { Bad "the adapter prototype could not drive the service" }
  else { Good "the adapter reached /api/identity, /api/info and generated a song through /api/sessions" }
}

function Step-Cleanup {
  Head "Cleanup"
  if (Test-Path -LiteralPath $Acemusic) {
    try { & $Acemusic service stop *>&1 | Out-Null } catch { Say "the service was not running" }
  }
  Start-Sleep -Seconds 3
  $listen = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
  if ($listen.Count -eq 0) { Good ("port " + $Port + " is closed") } else { Bad ("port " + $Port + " is still listening") }

  # The artifacts are copied out of the stand before it is deleted, so the report
  # keeps its evidence and the 13 GB of weights do not stay on the disk.
  $keep = Join-Path $PSScriptRoot "evidence"
  if (Test-Path -LiteralPath $Artifacts) {
    New-Item -ItemType Directory -Force -Path $keep | Out-Null
    Copy-Item -LiteralPath $Artifacts -Destination $keep -Recurse -Force
    Good ("evidence copied to " + $keep)
  }
  Remove-Item -LiteralPath $Root -Recurse -Force -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $Root) { Bad ("the stand is still at " + $Root) } else { Good ("the stand is deleted: " + $Root) }
  foreach ($trace in @((Join-Path $HOME ".local\share\acemusic"), (Join-Path $env:LOCALAPPDATA "acemusic"))) {
    if (Test-Path -LiteralPath $trace) { Bad ("left behind: " + $trace) } else { Good ("absent: " + $trace) }
  }
}

# --- Driver -------------------------------------------------------------------

switch ($What) {
  "preflight" { Step-Preflight }
  "cleanup"   { Step-Cleanup }
  "adapter"   { Step-Adapter }
  default {
    $lease = $null
    try {
      $lease = Acquire-Lease ("ACE Music V1 Flash trial: " + $What)
      if ($What -in @("service", "all")) { Step-Service $lease }
      if ($What -in @("songs", "all"))   { Step-Songs }
      if ($What -in @("studio", "all"))  { Step-Studio }
      if ($What -in @("issues", "all"))  { Step-Issues }
      if ($What -eq "all")               { Step-Adapter }
    } finally {
      try { & $Acemusic service stop *>&1 | Out-Null } catch { }
      Release-Lease $lease
    }
  }
}
