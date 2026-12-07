@echo off
setlocal
cd /d "%~dp0"
call corepack pnpm --filter @snarkroute/server exec tsx scripts/ball-flowers-categories.ts
set CATEGORIES_RC=%ERRORLEVEL%
call corepack pnpm --filter @snarkroute/server exec tsx scripts/ball-flowers-sync.ts
if errorlevel 1 exit /b 1
exit /b %CATEGORIES_RC%
