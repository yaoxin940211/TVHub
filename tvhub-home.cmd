@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
rem Distribute this file alone. Change this IP if the server moves.
set "TVHUB_SERVER=10.68.115.207"
set "TVHUB_SETUP=%~f0"
set "TVHUB_CHECK=0"
set "TVHUB_CHILD=0"
if /i "%~1"=="/elevated" set "TVHUB_CHILD=1"
if /i "%~1"=="/check" set "TVHUB_CHECK=1"
echo TVHub   http://tvhub.home/
echo.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command ^
  "$ErrorActionPreference = 'Stop'; try {" ^
  "$server = $env:TVHUB_SERVER;" ^
  "$here = (Get-NetIPAddress -AddressFamily IPv4).IPAddress -contains $server;" ^
  "$target = if ($here) { '127.0.0.1' } else { $server };" ^
  "$file = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts';" ^
  "$netsh = Join-Path $env:SystemRoot 'System32\netsh.exe';" ^
  "$curl = Join-Path $env:SystemRoot 'System32\curl.exe';" ^
  "Write-Host ('连接目标  ' + $target + ':3000');" ^
  "$lines = Get-Content -LiteralPath $file | ForEach-Object { ($_ -split '#')[0].Trim() };" ^
  "$entries = $lines | Where-Object { $_ -match '(^|\s)tvhub\.home\.?(\s|$)' };" ^
  "if ($entries | Where-Object { $_ -notmatch '^127\.0\.0\.2\s' }) { throw 'hosts 已有其他 tvhub.home 映射，未修改。' };" ^
  "if ($lines | Where-Object { $_ -match '^127\.0\.0\.2\s' -and $_ -notmatch '^127\.0\.0\.2\s+tvhub\.home$' }) { throw '127.0.0.2 已有其他域名映射，未修改。' };" ^
  "$rule = & $netsh interface portproxy show v4tov4 | Where-Object { $_ -match '^\s*127\.0\.0\.2\s+80\s+' };" ^
  "if ($LASTEXITCODE) { throw '无法读取端口转发规则。' };" ^
  "if ($rule -and $rule -notmatch ('^\s*127\.0\.0\.2\s+80\s+' + [regex]::Escape($target) + '\s+3000\s*$')) { throw ('已有其他端口转发，未修改。' + $rule) };" ^
  "if (!$rule -and (Get-NetTCPConnection -LocalAddress '0.0.0.0','127.0.0.2' -LocalPort 80 -State Listen -ErrorAction SilentlyContinue)) { throw '本机 80 端口已被占用。' };" ^
  "if ((Get-Service iphlpsvc).Status -ne 'Running') { throw '请先启动 Windows 的 IP Helper 服务。' };" ^
  "$status = & $curl -q --noproxy '*' -fsS --max-time 6 -H 'Host: tvhub.home' ('http://' + $target + ':3000/api/status') | ConvertFrom-Json;" ^
  "if ($LASTEXITCODE -or $status.service -ne 'TVHub' -or $status.local -ne $here) { throw '无法通过域名连接新版 TVHub。请确认同一局域网内的服务电脑已重启 TVHub。' };" ^
  "if ($env:TVHUB_CHECK -eq '1') { Write-Host '检查通过，未修改配置。'; exit 0 };" ^
  "if (!$rule -or !$entries) {" ^
  "  $user = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent());" ^
  "  if (!$user.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {" ^
  "    Write-Host '需要管理员权限来配置 hosts 和本机端口转发，请在 Windows 授权框中选择「是」。';" ^
  "    if ($env:TVHUB_CHILD -eq '1') { throw '未获得管理员权限。' };" ^
  "    $child = Start-Process -FilePath $env:TVHUB_SETUP -ArgumentList '/elevated' -Verb RunAs -Wait -PassThru;" ^
  "    exit $child.ExitCode" ^
  "  };" ^
  "  if (!$rule) {" ^
  "    & $netsh interface portproxy add v4tov4 listenaddress=127.0.0.2 listenport=80 ('connectaddress=' + $target) connectport=3000;" ^
  "    if ($LASTEXITCODE) {throw '无法添加端口转发。'}" ^
  "  };" ^
  "  if (!$entries) {" ^
  "    try { [IO.File]::AppendAllText($file, [Environment]::NewLine + '127.0.0.2 tvhub.home' + [Environment]::NewLine, [Text.Encoding]::ASCII) }" ^
  "    catch { if (!$rule) { & $netsh interface portproxy delete v4tov4 listenaddress=127.0.0.2 listenport=80 }; throw }" ^
  "  };" ^
  "  Start-Sleep -Seconds 2" ^
  "};" ^
  "$result = & $curl -q --noproxy '*' -fsS --max-time 6 http://tvhub.home/api/status | ConvertFrom-Json;" ^
  "if ($LASTEXITCODE -or $result.service -ne 'TVHub' -or $result.local -ne $here) { throw '已写入配置，但连接验证失败。请稍后再次运行检查。' };" ^
  "} catch { Write-Host $_.Exception.Message -ForegroundColor Red; exit 1 }"
set "result=%errorlevel%"
if "%TVHUB_CHECK%"=="1" exit /b %result%
if "%TVHUB_CHILD%"=="1" (
  if not "%result%"=="0" pause
  exit /b %result%
)
if "%result%"=="0" echo 配置成功！请在浏览器打开 http://tvhub.home/
if not "%result%"=="0" echo 如果无法配置，仍可尝试直接访问 http://%TVHUB_SERVER%:3000/
echo.
pause
exit /b %result%
