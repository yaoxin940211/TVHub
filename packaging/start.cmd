@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
title TVHub
cd /d "%~dp0" || exit /b 1
if not defined PORT set "PORT=3000"
set "PATH=%CD%\runtime;%PATH%"
set "NODE_OPTIONS="
set "NODE_PATH="
set "OPEN=--open"
if defined TVHUB_NO_BROWSER set "OPEN="
rem Parse the rest before the updater can replace this file.
(
  if not "%TVHUB_AUTO_UPDATE%"=="0" (
    call ".\update.cmd" /auto
    if errorlevel 2 exit /b 1
  )
  ".\runtime\node.exe" --disable-warning=ExperimentalWarning ".\runtime\server.cjs" %OPEN%
  if errorlevel 1 (
    echo TVHub failed to start. Check the message above and README.txt.
    pause
    exit /b 1
  )
  exit /b 0
)
