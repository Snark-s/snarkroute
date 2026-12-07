@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -Command "$s=Read-Host 'Paste your Yandex Forms OAuth token (hidden)' -AsSecureString; $p=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($p) | & corepack.cmd pnpm --filter '@snarkroute/server' exec tsx scripts/yandex-forms-connect.ts --setup; $rc=$LASTEXITCODE } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p); $s.Dispose() }; exit $rc"
echo.
pause
