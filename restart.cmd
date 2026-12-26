@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
set "TVHUB_CHECK_ONLY=0"
if /i "%~1"=="--check" set "TVHUB_CHECK_ONLY=1"
rem Only operate on an existing TVHub task for this exact installation.
powershell.exe -NoProfile -NonInteractive -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$task = Get-ScheduledTask -TaskPath '\' -TaskName 'TVHub' -ErrorAction SilentlyContinue;" ^
  "$entry = Join-Path $PWD 'start.cmd';" ^
  "if (!$task -or $task.State -eq 'Disabled' -or $task.Actions.Count -ne 1 -or $task.Actions.WorkingDirectory -ne $PWD.Path -or $task.Actions.Arguments -notmatch ([regex]::Escape($entry)+'(?=[\s\x22]|$)')) {throw 'No matching TVHub task. For a manual installation use stop.cmd then start.cmd.'};" ^
  "foreach ($file in 'dist\index.html','node_modules\.bin\tsx.cmd','src\catalog-worker.cjs','start.cmd','src\server.ts') { if (!(Test-Path -LiteralPath $file -PathType Leaf)) {throw ('Missing '+$file)} };" ^
  "Write-Host ('TVHub '+$task.State+' in '+$PWD.Path);" ^
  "if ($env:TVHUB_CHECK_ONLY -eq '1') {exit 0};" ^
  "$user = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent());" ^
  "if (!$user.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {throw 'Right-click restart.cmd and choose Run as administrator.'};" ^
  "if ($task.State -eq 'Running') {" ^
  "  Stop-ScheduledTask -InputObject $task;" ^
  "  for ($n=0; $n -lt 50; $n++) { if ((Get-ScheduledTask -TaskPath '\' -TaskName TVHub).State -ne 'Running') {break}; Start-Sleep -Milliseconds 200 };" ^
  "  if ($n -eq 50) {throw 'TVHub is still running. Check Task Scheduler.'}" ^
  "};" ^
  "Start-ScheduledTask -InputObject $task;" ^
  "for ($n=0; $n -lt 45; $n++) {" ^
  "  Start-Sleep -Seconds 1;" ^
  "  try {$s=Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/status' -TimeoutSec 2; if ($s.service -eq 'TVHub' -and $s.api -ge 2) {Write-Host 'TVHub is ready at http://127.0.0.1:3000/';exit 0}} catch {}" ^
  "}; throw 'Task launched. TVHub did not answer on port 3000. Check the configured port and Task Scheduler.'"
if errorlevel 1 (
  if "%TVHUB_CHECK_ONLY%"=="0" pause
  exit /b 1
)
exit /b 0
