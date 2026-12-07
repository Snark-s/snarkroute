@echo off
setlocal
cd /d "%~dp0"
call corepack pnpm --filter @snarkroute/server exec tsx scripts/ball-flowers-sync.ts
pause
