[CmdletBinding()]
param(
  [switch]$OwnerApproved,
  [switch]$AllowInstall,
  [string]$RepoUrl = "https://github.com/azakhary/humanoit.git",
  [string]$Branch = "main",
  [string]$StageRoot = "$env:LOCALAPPDATA\SnarkRoute-Isolated"
)

$ErrorActionPreference = "Stop"
if (-not ($OwnerApproved -and $AllowInstall)) {
  throw "Остановка безопасности: установка запрещена. После ответа владельца передайте -OwnerApproved -AllowInstall."
}

$node = Get-Command node -ErrorAction Stop
$nodeVersion = [Version]((& $node.Source --version).TrimStart("v"))
if ($nodeVersion -lt [Version]"22.12.0") { throw "Нужен Node.js >= 22.12.0, найден $nodeVersion" }

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$root = Join-Path ([IO.Path]::GetFullPath($StageRoot)) "humanoit-$stamp"
$repo = Join-Path $root "repo"
$logs = Join-Path $root "logs"
New-Item -ItemType Directory -Force -Path $logs | Out-Null

"started=$([DateTime]::UtcNow.ToString('o'))" | Set-Content (Join-Path $logs "stage2.txt")
"node=$nodeVersion" | Add-Content (Join-Path $logs "stage2.txt")
"repo=$RepoUrl branch=$Branch" | Add-Content (Join-Path $logs "stage2.txt")

git clone --branch $Branch --single-branch $RepoUrl $repo 2>&1 | Tee-Object (Join-Path $logs "git-clone.log")
Push-Location $repo
try {
  npm ci 2>&1 | Tee-Object (Join-Path $logs "npm-ci.log")
  npm run licenses:check 2>&1 | Tee-Object (Join-Path $logs "licenses-check.log")
  Write-Host "Запустите npm run dev в этом каталоге. Companion запускается только командой Show command из UI во втором терминале."
  Write-Host "После ручного UI-сценария сохраните экспорт GLB/OBJ и Blender-логи в $root\artifacts."
  npm run dev 2>&1 | Tee-Object (Join-Path $logs "dev.log")
}
finally { Pop-Location }
