@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul || (echo Please install Node.js 22.16+ & pause & exit /b 1)
for %%T in (ffmpeg.exe ffprobe.exe) do (
  where %%T >nul 2>nul || (echo Missing %%T. Install FFmpeg and add its bin folder to PATH. & pause & exit /b 1)
)
if not exist node_modules\.bin\tsx.cmd call npm ci
if not exist dist\index.html call npm run build
if not defined PORT set "PORT=3000"
echo TVHub http://127.0.0.1:%PORT%/
echo Administrator credentials: data\initial-admin.txt
call npm run serve
if errorlevel 1 pause
