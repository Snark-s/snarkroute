@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
if not defined SNARKROUTE_RADAR_TELEGRAM_HOME set "SNARKROUTE_RADAR_TELEGRAM_HOME=%LOCALAPPDATA%\SnarkRoute\TechRadarTelegram"
set "RADAR_GROUP=%~1"
if not defined RADAR_GROUP set "RADAR_GROUP=c/2210543990"
if not exist "%SNARKROUTE_RADAR_TELEGRAM_HOME%\venv\Scripts\python.exe" (
  python -m venv "%SNARKROUTE_RADAR_TELEGRAM_HOME%\venv"
  if errorlevel 1 goto failed
)
"%SNARKROUTE_RADAR_TELEGRAM_HOME%\venv\Scripts\python.exe" -m pip install "Telethon>=1.40,<2"
if errorlevel 1 goto failed
"%SNARKROUTE_RADAR_TELEGRAM_HOME%\venv\Scripts\python.exe" "apps\server\scripts\radar-telegram-group.py" login "%RADAR_GROUP%"
if errorlevel 1 goto failed
echo Telegram group authorized. Open Tech Radar or restart SnarkRoute if needed.
pause
exit /b 0
:failed
echo Setup failed. Check the messages above.
pause
exit /b 1
