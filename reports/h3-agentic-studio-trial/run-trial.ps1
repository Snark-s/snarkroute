[CmdletBinding()]
param(
  [switch]$Execute,
  [switch]$RunDryTests,
  [switch]$RunGpuTrial,
  [string]$InputClip,
  [string]$TrialRoot = $env:H3_TRIAL_ROOT
)

$ErrorActionPreference = 'Stop'
$repoUrl = 'https://github.com/benderblender/h3-agentic-studio.git'
if (-not $TrialRoot) { throw 'Set H3_TRIAL_ROOT to a dedicated folder outside the Workshop worktree.' }
$resolvedRoot = [IO.Path]::GetFullPath($TrialRoot)
$worktree = [IO.Path]::GetFullPath((Get-Location).Path)
if ($resolvedRoot.StartsWith($worktree, [StringComparison]::OrdinalIgnoreCase)) {
  throw "TrialRoot must be outside the Workshop worktree: $resolvedRoot"
}
$projectDir = Join-Path $resolvedRoot 'h3-agentic-studio'
$venvDir = Join-Path $resolvedRoot 'venv'
$logDir = Join-Path $resolvedRoot 'logs'
if ($RunGpuTrial -and -not $InputClip) { throw 'RunGpuTrial requires -InputClip.' }
if (-not $Execute) {
  Write-Host "PLAN ONLY: no clone/install/download/run. Target: $resolvedRoot"
  Write-Host "Would clone $repoUrl, create venv, install requirements, run dry tests and optionally one GPU trial."
  exit 0
}
if ($env:H3_OWNER_APPROVED -ne 'YES') {
  throw 'Blocked: set H3_OWNER_APPROVED=YES only after the owner answers yes through the Secretary queue.'
}

New-Item -ItemType Directory -Force -Path $resolvedRoot, $logDir | Out-Null
if (-not (Test-Path (Join-Path $projectDir '.git'))) { git clone --branch main --single-branch $repoUrl $projectDir }
if (-not (Test-Path $venvDir)) { py -3.10 -m venv $venvDir }
$python = Join-Path $venvDir 'Scripts/python.exe'
& $python -m pip install --upgrade pip
& $python -m pip install -r (Join-Path $projectDir 'studio_requirements.txt')

$env:H3_TRIAL_ROOT = $resolvedRoot
$env:PYTHONUNBUFFERED = '1'
Push-Location $projectDir
try {
  if ($RunDryTests) {
    & $python -m pytest studio_tests -q 2>&1 | Tee-Object (Join-Path $logDir 'unit-tests.log')
    if ($LASTEXITCODE -ne 0) { throw "Unit tests failed: $LASTEXITCODE" }
  }
  if ($RunGpuTrial) {
    $tela = Join-Path $projectDir 'bin/tela.exe'
    if (-not (Test-Path $tela)) { throw 'GPU trial blocked: bin/tela.exe is missing.' }
    & $python -m studio.check_doctor 2>&1 | Tee-Object (Join-Path $logDir 'doctor.log')
    if ($LASTEXITCODE -ne 0) { throw "check_doctor failed: $LASTEXITCODE" }
    Write-Host 'GPU trial is intentionally a project-specific command placeholder: inspect README/API after clone before filling it.'
    throw 'GPU trial not started: exact launcher and weight paths require a reviewed manifest and owner approval.'
  }
} finally { Pop-Location }
