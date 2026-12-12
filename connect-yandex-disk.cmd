@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -Command "$s=Read-Host 'Paste your Yandex Disk OAuth token (hidden)' -AsSecureString; $p=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($p) | & corepack.cmd pnpm --filter '@snarkroute/server' exec tsx scripts/ball-flowers-table-sync.ts --setup; $rc=$LASTEXITCODE } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p); $s.Dispose() }; exit $rc"
if errorlevel 1 goto done
call corepack pnpm --filter @snarkroute/server exec tsx scripts/ball-flowers-table-sync.ts
:done
echo.
pause
