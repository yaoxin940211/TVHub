@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
set "mode=Restart"
if /i "%~1"=="--check" set "mode=Check"
if not "%~1"=="" if "%mode%"=="Restart" exit /b 2
if not "%~2"=="" exit /b 2
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ".\packaging\restart.ps1" -Mode %mode%
exit /b %errorlevel%
