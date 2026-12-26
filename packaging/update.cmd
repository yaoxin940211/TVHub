@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0" || exit /b 2
if /i "%~1"=="/web" (
  "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ".\update.ps1" -Mode Web -ServerId "%~2" -ExpectedTag "%~3" -RequestId "%~4"
  exit /b
)
set "MODE=Install"
if /i "%~1"=="/check" set "MODE=Check"
if /i "%~1"=="/auto" set "MODE=Startup"
rem Parse the entire block before the updater replaces this file.
(
  "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ".\update.ps1" -Mode %MODE%
  if errorlevel 2 (
    if /i "%~1"=="" pause
    exit /b 2
  )
  if errorlevel 1 (
    if /i "%~1"=="" pause
    exit /b 1
  )
  if /i "%~1"=="" pause
  exit /b 0
)
