@echo off
setlocal
set "LOG=%~dp0ball-flowers-sync-last.log"
set "PATH=C:\Program Files\nodejs;C:\Windows\System32\OpenSSH;%PATH%"
call :sync > "%LOG%" 2>&1
set "RC=%ERRORLEVEL%"
type "%LOG%"
exit /b %RC%
:sync
echo START %DATE% %TIME%
cd /d "%~dp0apps\server" || exit /b 2
"C:\Program Files\nodejs\node.exe" --import tsx scripts/ball-flowers-categories.ts
set "CATEGORIES_RC=%ERRORLEVEL%"
echo CATEGORIES_RC=%CATEGORIES_RC%
"C:\Program Files\nodejs\node.exe" --import tsx scripts/ball-flowers-sync.ts
set "APPS_RC=%ERRORLEVEL%"
echo APPS_RC=%APPS_RC%
if not "%APPS_RC%"=="0" exit /b %APPS_RC%
"C:\Program Files\nodejs\node.exe" --import tsx scripts/ball-flowers-table-sync.ts
set "TABLE_RC=%ERRORLEVEL%"
echo TABLE_RC=%TABLE_RC%
echo END %DATE% %TIME%
if not "%TABLE_RC%"=="0" exit /b %TABLE_RC%
exit /b %CATEGORIES_RC%
