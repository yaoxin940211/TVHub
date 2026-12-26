@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
rem Match this installation's server, even when start.cmd used a custom PORT.
rem CIM timestamps have microsecond precision (10 ticks). Guard against PID reuse.
powershell.exe -NoProfile -NonInteractive -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$runtime = Join-Path $PWD 'runtime\node.exe';" ^
  "$task = Get-ScheduledTask -TaskPath '\' -TaskName 'TVHub' -ErrorAction SilentlyContinue;" ^
  "if ($task.State -eq 'Running' -and $task.Actions.WorkingDirectory -eq $PWD.Path -and $task.Actions.Arguments -match [regex]::Escape((Join-Path $PWD 'start.cmd'))) {" ^
  "  $user = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent());" ^
  "  if (!$user.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {" ^
  "    $stop = Start-Process -FilePath (Join-Path $PWD 'stop.cmd') -Verb RunAs -WindowStyle Hidden -Wait -PassThru;" ^
  "    if ($stop.ExitCode -ne 0) { throw 'TVHub could not be stopped.' }" ^
  "    Write-Host 'TVHub stopped.'; exit 0" ^
  "  }" ^
  "}" ^
  "$preflight = Join-Path $PWD 'node_modules\tsx\dist\preflight.cjs';" ^
  "$source = ' --require ' + [regex]::Escape($preflight) + ' --import \S+ src/server\.ts$';" ^
  "$servers = Get-CimInstance Win32_Process -Filter 'Name = ''node.exe''' | Where-Object {" ^
  "  $cmd = ([string]$_.CommandLine).Trim().Replace([string][char]34, '');" ^
  "  ($_.ExecutablePath -eq $runtime -and $cmd -match ' (?:\.\\)?runtime\\server\.cjs(?: --open)?$') -or ($cmd -match $source)" ^
  "};" ^
  "if (!$servers) { Write-Host 'TVHub is not running in this folder.'; exit 0 }" ^
  "foreach ($server in $servers) {" ^
  "  $process = Get-Process -Id $server.ProcessId -ErrorAction SilentlyContinue;" ^
  "  if (!$process) { continue }" ^
  "  if ([Math]::Abs($process.StartTime.Ticks - $server.CreationDate.Ticks) -ge 10) { throw 'Process changed. Please retry.' }" ^
  "  Stop-Process -InputObject $process -Force;" ^
  "  if (!$process.WaitForExit(5000)) { throw 'TVHub did not stop in time.' }" ^
  "};" ^
  "Write-Host 'TVHub stopped.'"
if errorlevel 1 (
  echo Could not stop TVHub. Check the message above.
  exit /b 1
)
