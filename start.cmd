@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
where node >nul 2>nul || (echo Please install Node.js 22.16+ & pause & exit /b 1)
if not exist node_modules\.bin\tsx.cmd call npm ci
if errorlevel 1 goto failed
if not exist dist\index.html call npm run build
if errorlevel 1 goto failed
if not defined PORT set "PORT=3000"
if not defined TVHUB_MEDIA_PORT_RANGES if exist "media-ports.txt" set /p "TVHUB_MEDIA_PORT_RANGES="<"media-ports.txt"
echo TVHub http://127.0.0.1:%PORT%/
echo Administrator credentials: data\initial-admin.txt
call npm run serve
if not errorlevel 1 exit /b 0
:failed
pause
exit /b 1
