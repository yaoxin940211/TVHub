@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "TVHUB_CP="
for /f "tokens=2 delims=:" %%C in ('chcp') do set "TVHUB_CP=%%C"
chcp 65001 >nul
rem Keep the PowerShell code in this file so it can be distributed alone.
set "TVHUB_SETUP=%~f0"
set "TVHUB_SERVER="
set "TVHUB_PLAN="
set "TVHUB_MODE=%~1"
if /i "%~1"=="/elevated" (
  set "TVHUB_SERVER=%~2"
  set "TVHUB_PLAN=%~3"
) else if not "%~2"=="" (
  set "TVHUB_MODE=invalid"
)
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command ^
  "$code = [IO.File]::ReadAllText($env:TVHUB_SETUP) -split '(?m)^# PowerShell\r?$', 2; & ([scriptblock]::Create($code[1]))"
set "result=%errorlevel%"
if /i "%TVHUB_MODE%"=="/elevated" if not "%result%"=="0" pause
if defined TVHUB_CP chcp %TVHUB_CP% >nul
exit /b %result%

# PowerShell
$ErrorActionPreference = 'Stop'
$mode = $env:TVHUB_MODE
$check = $mode -eq '/check'
$view = $mode -eq '/status'
$child = $mode -eq '/elevated'

function Test-TVHubAddress($value) {
  # Match the private IPv4 networks accepted by the server, plus the local service.
  $ip = $null
  return $value -eq '127.0.0.1' -or ($value -match '^(10|172\.(1[6-9]|2\d|3[01])|192\.168)\.' -and
    [ipaddress]::TryParse($value, [ref]$ip) -and $ip.ToString() -eq $value)
}

function Get-TVHubRule {
  $rules = & $netsh interface portproxy show v4tov4
  if ($LASTEXITCODE) { throw '无法读取端口转发规则。' }
  $entries = @($rules | Where-Object { $_ -match '^\s*127\.0\.0\.2\s+80\s+' })
  if ($entries.Count -gt 1) { throw '127.0.0.2:80 存在多条转发规则，未修改。' }
  $rule = [pscustomobject]@{
    Wildcard = [bool]($rules -match '^\s*0\.0\.0\.0\s+80\s+')
    Address = $null
    Port = $null
    Target = $null
  }
  if ($entries.Count) {
    $fields = $entries[0].Trim() -split '\s+'
    $rule.Address = $fields[2]
    $rule.Port = $fields[3]
    $rule.Target = if ($fields.Count -eq 4 -and $rule.Port -eq '3000' -and (Test-TVHubAddress $rule.Address)) {
      $rule.Address
    } else { 'other' }
  }
  return $rule
}

function Test-TVHubConnection($url, $hostName, $here, $expectedIP, [switch]$Retry) {
  $headers = @()
  if ($hostName) { $headers = @('-H', ('Host: ' + $hostName)) }
  # A cached DNS entry can still return a valid TVHub response from the old server.
  $delays = if ($Retry) { 0, 500, 1500 } else { 0 }
  $timeout = if ($Retry) { 2 } else { 6 }
  foreach ($delay in $delays) {
    if ($delay) { Start-Sleep -Milliseconds $delay }
    try {
      $reply = @(& $curl -q --noproxy '*' -fs --max-time $timeout --max-filesize 65536 @headers --write-out '\n%{http_code} %{remote_ip}' ($url + 'api/status'))
      if ($LASTEXITCODE -or $reply.Count -lt 2 -or $reply[-1] -ne ('200 ' + $expectedIP)) { continue }
      $response = ($reply[0..($reply.Count - 2)] -join ' ') | ConvertFrom-Json
      if ($response.service -is [string] -and $response.service -ceq 'TVHub' -and
          $response.local -is [bool] -and $response.local -eq $here) { return $true }
    } catch [System.Management.Automation.CommandNotFoundException] {
      throw '找不到 Windows curl.exe，无法检查 TVHub 连接。'
    } catch { continue }
  }
  return $false
}

function Show-TVHubStatus {
  if (!$entry) {
    Write-Host '本机尚未配置 tvhub.home。可选择 1 进行配置。'
    if ((Get-TVHubRule).Target) { Write-Host '127.0.0.2:80 存在转发规则，但没有对应的域名映射。' }
    return 1
  }
  Write-Host ('域名映射    tvhub.home -> ' + $mapped)
  if ($mapped -eq '127.0.0.2') {
    $name = 'tvhub.home'
    $rule = Get-TVHubRule
    if (!$rule.Target) {
      if (!$recorded) { throw '连接异常，缺少 127.0.0.2:80 的转发规则。请核对未标记的 hosts 映射。' }
      Write-Host ('原配置目标  ' + $recorded + ':3000')
      throw '连接异常，缺少 127.0.0.2:80 的转发规则。请选择 1 重新配置。'
    }
    $destination = $rule.Address
    Write-Host ('端口转发    127.0.0.2:80 -> ' + $destination + ':' + $rule.Port)
    if ($rule.Port -ne '3000') { throw '转发端口与 TVHub 的 3000 端口不符，未测试其他服务。' }
    $mismatch = $recorded -and $recorded -ne $destination
    if ($mismatch) { throw ('当前转发目标与原配置 ' + $recorded + ':3000 不符，未访问其他目标。') }
  } else {
    $destination = $mapped
    $name = 'tvhub.home:3000'
    Write-Host '访问方式    直连（无需端口转发）'
  }
  if (!(Test-TVHubAddress $destination)) { throw '当前目标不是局域网 IPv4 地址，未访问该目标。' }
  $here = $destination -eq '127.0.0.1'
  $endpoint = $destination + ':3000'
  $url = 'http://' + $name + '/'
  Write-Host ('服务器地址  ' + $endpoint + $(if ($here) { '（本机）' }))
  Write-Host ('访问地址    ' + $url)
  $serverOK = Test-TVHubConnection ('http://' + $endpoint + '/') $name $here $destination
  if ($serverOK) { Write-Host '服务连接    正常' -ForegroundColor Green }
  else { Write-Host '服务连接    异常' -ForegroundColor Red }
  $domainOK = Test-TVHubConnection $url $null $here $mapped
  if ($domainOK) { Write-Host '域名访问    正常' -ForegroundColor Green }
  else { Write-Host '域名访问    异常' -ForegroundColor Red }
  if (!$serverOK) { throw '请检查服务器 IP、网络和 TVHub 服务状态。' }
  if (!$domainOK) { throw '请检查域名映射和转发规则，或选择 1 重新配置。' }
  return 0
}

function Set-TVHubRule($before, $after, [ref]$changed) {
  $current = (Get-TVHubRule).Target
  if ($null -eq $changed -and $current -eq $after) { return }
  if ($current -ne $before) { throw '端口转发规则已变化，请重新运行。' }
  if ($after) {
    $action = if ($before) { 'set' } else { 'add' }
    & $netsh interface portproxy $action v4tov4 listenaddress=127.0.0.2 listenport=80 ('connectaddress=' + $after) connectport=3000 | Out-Host
  } else {
    & $netsh interface portproxy delete v4tov4 listenaddress=127.0.0.2 listenport=80 | Out-Host
  }
  # Verify the write even if netsh failed. A partial change must still be rolled back.
  $failed = $LASTEXITCODE
  if ($null -ne $changed) { $changed.Value = $true }
  $applied = (Get-TVHubRule).Target -eq $after
  if ($null -ne $changed) { $changed.Value = $applied }
  if ($failed -or !$applied) { throw '端口转发未能按预期更新。' }
}

function Get-TVHubHosts {
  if (![IO.File]::Exists($file)) { return $null }
  return $encoding.GetString([IO.File]::ReadAllBytes($file))
}

function Set-TVHubHosts($before, $after) {
  $temp = $file + '.' + [IO.Path]::GetRandomFileName()
  try {
    if ($null -ne $after) { [IO.File]::WriteAllBytes($temp, $encoding.GetBytes($after)) }
    if (![object]::Equals((Get-TVHubHosts), $before)) { throw 'hosts 文件已变化，请重新运行。' }
    if ($null -eq $after) {
      # Only undo creation of a previously missing, still unchanged hosts file.
      [IO.File]::Delete($file)
    } elseif ($null -eq $before) {
      [IO.File]::Move($temp, $file)
    } else {
      [IO.File]::Replace($temp, $file, [NullString]::Value)
    }
  } finally {
    [IO.File]::Delete($temp)
  }
}

# Each invocation has fresh settings and rollback state.
function Invoke-TVHubAction($server, $clear, $view) {
  $ruleChanged = $false
  $hostsChanged = $false
  $lock = $null
  $locked = $false
  try {
    if (!$clear -and !$view) {
      while ($true) {
        if (!$server -and !$child) {
          Write-Host '请输入 TVHub 服务电脑的局域网 IPv4 地址（如 192.168.1.100，直接回车取消） ' -NoNewline
          $server = ([string][Console]::ReadLine()).Trim()
          if (!$server) { Write-Host '已取消。'; return 1 }
        }
        if (Test-TVHubAddress $server) { break }
        if ($child) { throw '无效的服务器 IPv4 地址。' }
        Write-Host '请输入 10.x.x.x、172.16–31.x.x 或 192.168.x.x 的局域网地址，本机可用 127.0.0.1。' -ForegroundColor Yellow
        $server = $null
      }
      $here = $server -eq '127.0.0.1' -or (Get-NetIPAddress -AddressFamily IPv4).IPAddress -contains $server
      $target = if ($here) { '127.0.0.1' } else { $server }
      Write-Host ('连接目标  ' + $target + ':3000')
    }
    $file = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
    $netsh = Join-Path $env:SystemRoot 'System32\netsh.exe'
    $curl = Join-Path $env:SystemRoot 'System32\curl.exe'

    # Read hosts byte-for-byte so unrelated comments, the BOM and line endings survive.
    $encoding = [Text.Encoding]::GetEncoding(28591)
    $original = Get-TVHubHosts
    $content = [string]$original
    if ($content.Contains([char]0)) { throw 'hosts 含有空字符，可能是 UTF-16 文件。为避免损坏文件，未修改。' }
    $bom = $encoding.GetString([Text.Encoding]::UTF8.GetPreamble())
    if (!$content.StartsWith($bom, [StringComparison]::Ordinal)) { $bom = '' }
    $content = $content.Substring($bom.Length)
    $lines = $content -split '(?<=\n)'
    $entryIndex = -1
    $entry = ''
    $shared = $false
    for ($i = 0; $i -lt $lines.Count; $i++) {
      $active = ($lines[$i] -split '#')[0].Trim()
      if ($active -match '^127\.0\.0\.2\s' -and $active -notmatch '^127\.0\.0\.2\s+tvhub\.home$') {
        $shared = $true
      }
      if ($active -notmatch '(^|\s)tvhub\.home\.?(\s|$)') { continue }
      if ($entryIndex -ge 0) { throw 'hosts 中有多条 tvhub.home 映射，未修改。' }
      $entryIndex = $i
      $entry = $lines[$i].Trim()
      $mapped = ($active -split '\s+')[0]
    }

    # Only the old exact hosts entry plus a dedicated :3000 rule identifies a legacy proxy.
    $legacy = $entry -eq '127.0.0.2 tvhub.home'
    $tagged = $entry -match '^127\.0\.0\.2 tvhub\.home # TVHub proxy=(\d+(?:\.\d+){3})$'
    $recorded = if ($tagged) { $Matches[1] }
    if ($view) { return (Show-TVHubStatus) }
    $rule = Get-TVHubRule
    $oldRule = $rule.Target
    $owned = !$shared -and $oldRule -and $oldRule -ne 'other' -and ($legacy -or $recorded -eq $oldRule)
    $managed = ($legacy -and $owned) -or $tagged -or $entry -match '^\d+(?:\.\d+){3} tvhub\.home # TVHub$'
    $newRule = $oldRule
    if ($clear) {
      if (!$entry) {
        if ($oldRule) { Write-Host '未找到 tvhub.home 映射，保留无法确认归属的端口转发。' }
        else { Write-Host '本机没有需要清除的 tvhub.home 配置。' }
        return 0
      }
      if (!$managed) {
        throw '无法确认该 tvhub.home 映射由脚本创建，未修改。'
      }
      $mapping = ''
      Write-Host ('将删除 hosts 记录  ' + $entry)
      if ($owned) {
        Write-Host ('将删除端口转发  127.0.0.2:80 -> ' + $oldRule + ':3000')
        $newRule = $null
      } elseif ($oldRule) {
        Write-Host '已有端口转发与 TVHub 记录不符或由其他域名共用，将保留。' -ForegroundColor Yellow
      }
      $action = 'clear'
      if (!$child) {
        Write-Host '确认清除以上配置吗？输入 Y 确认，直接回车取消 ' -NoNewline
        if (([string][Console]::ReadLine()).Trim() -ne 'Y') { Write-Host '已取消，未修改配置。'; return 0 }
      }
      $success = '已清除本机的 tvhub.home 配置。'
    } else {
      $listeners = (Get-NetTCPConnection -LocalPort 80 -State Listen -ErrorAction SilentlyContinue).LocalAddress
      $reason = if ($entry -and !$managed -and $mapped -eq $target) { '保留已有的服务器映射' }
        elseif ($shared) { '127.0.0.2 已由其他域名使用' }
        elseif ($rule.Wildcard -or $listeners -contains '0.0.0.0' -or ($oldRule -and !$owned) -or
          (!$oldRule -and $listeners -contains '127.0.0.2')) { '本机 80 端口已被占用' }
        elseif ((Get-Service iphlpsvc -ErrorAction SilentlyContinue).Status -ne 'Running') { 'IP Helper 服务未运行' }
      $direct = [bool]$reason
      if ($direct) {
        Write-Host ($reason + '，使用 3000 端口直连。') -ForegroundColor Yellow
        $address = $target
        $mapping = $address + ' tvhub.home # TVHub'
        $name = 'tvhub.home:3000'
        if ($owned) { $newRule = $null }
      } else {
        $address = '127.0.0.2'
        $mapping = $address + ' tvhub.home # TVHub proxy=' + $target
        $name = 'tvhub.home'
        $newRule = $target
      }
      if ($entry -and !$managed) {
        if (!$direct -or $mapped -ne $address) { throw 'hosts 已有其他 tvhub.home 映射，未修改。' }
        $mapping = $entry
      }
      $url = 'http://' + $name + '/'
      Write-Host ('访问地址  ' + $url)
      if (!(Test-TVHubConnection ('http://' + $target + ':3000/') $name $here $target)) {
        throw '无法连接 TVHub。请检查服务器 IP、局域网和服务状态。'
      }
      if ($check) { Write-Host '检查通过，未修改配置。'; return 0 }
      $action = $server
      $success = '配置成功！请在浏览器打开 ' + $url
    }

    $changeRule = $oldRule -ne $newRule
    $changeHosts = $entry -ne $mapping
    # Recheck the proposed changes after UAC, including the selected access mode.
    $plan = (($entry, $oldRule, $newRule, $mapping) -join '_') -replace '[^0-9a-z._-]', '-'
    if ($child -and $env:TVHUB_PLAN -ne $plan) { throw '授权期间配置已变化，请重新运行。' }
    if ($changeRule -or $changeHosts) {
      $user = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
      if (!$user.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        if ($child) { throw '未获得管理员权限。' }
        Write-Host '需要管理员权限来配置本机，请在 Windows 授权框中选择「是」。'
        try {
          $process = Start-Process -FilePath $env:TVHUB_SETUP -ArgumentList '/elevated',$action,$plan -Verb RunAs -Wait -PassThru
        } catch {
          if ($_.Exception.GetBaseException().NativeErrorCode -eq 1223) { throw '已取消管理员授权，未修改配置。' }
          throw
        }
        if ($null -eq $process.ExitCode) { throw '无法确认管理员操作结果，请查看当前配置。' }
        if ($process.ExitCode -eq 0) { Write-Host $success }
        else { Write-Host '管理员操作未完成，请检查当前配置。' -ForegroundColor Red }
        return $process.ExitCode
      }
      # Serialize only the write, verification and rollback, never the prompts or UAC.
      $lock = [Threading.Mutex]::new($false, 'Global\TVHub.Home.Setup')
      try { $locked = $lock.WaitOne(0) }
      catch [Threading.AbandonedMutexException] { $locked = $true }
      if (!$locked) { throw '另一个窗口正在更新 tvhub.home，请稍后重试。' }
      if (![object]::Equals((Get-TVHubHosts), $original)) { throw 'hosts 文件已变化，请重新运行。' }
      if ($changeRule) { Set-TVHubRule $oldRule $newRule ([ref]$ruleChanged) }
      if ($changeHosts) {
        if ($entryIndex -ge 0) {
          $lines[$entryIndex] = if ($clear) { '' } else { $lines[$entryIndex].Replace($entry, $mapping) }
          $updated = $bom + ($lines -join '')
        } else {
          $eol = if ($content.Contains("`n") -and !$content.Contains("`r`n")) { "`n" } else { "`r`n" }
          # Keep an unterminated final line intact when the mapping is later removed.
          $updated = if ($content.EndsWith("`n")) { $bom + $content + $mapping + $eol }
            else { $bom + $mapping + $eol + $content }
        }
        Set-TVHubHosts $original $updated
        $hostsChanged = $true
      }
      if ($clear) {
        if (![object]::Equals((Get-TVHubHosts), $updated) -or ($owned -and (Get-TVHubRule).Target)) {
          throw '清除后验证失败。'
        }
        Write-Host $success
        return 0
      }
    }
    if (!$direct -and (Get-TVHubRule).Target -ne $target) { throw '转发目标验证失败。' }
    if (!(Test-TVHubConnection $url $null $here $address -Retry:($changeRule -or $changeHosts))) {
      throw ('连接验证失败，请稍后再次运行检查。访问地址 ' + $url)
    }
    Write-Host $success
    return 0
  } catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    if ($hostsChanged -or $ruleChanged) {
      $restored = $true
      if ($hostsChanged) {
        try { Set-TVHubHosts $updated $original }
        catch { $restored = $false; Write-Host ('恢复 hosts 失败。' + $_.Exception.Message) -ForegroundColor Red }
      }
      if ($ruleChanged) {
        try { Set-TVHubRule $newRule $oldRule }
        catch { $restored = $false; Write-Host ('恢复端口转发失败。' + $_.Exception.Message) -ForegroundColor Red }
      }
      if ($restored) { Write-Host '已恢复原配置。' }
    }
    if ($target -and !$check) { Write-Host ('如果无法配置，仍可尝试直接访问 http://' + $target + ':3000/') }
    return 1
  } finally {
    if ($locked) { $lock.ReleaseMutex() }
    if ($lock) { $lock.Dispose() }
  }
}

$banner = "TVHub   tvhub.home`n"
$clear = $mode -eq '/clear' -or ($child -and $env:TVHUB_SERVER -eq 'clear')
if ($child -or $check -or $clear -or $view) {
  Write-Host $banner
  exit (Invoke-TVHubAction $env:TVHUB_SERVER $clear $view)
}
if ($mode) {
  Write-Host '用法  tvhub-home.cmd [ /status | /check | /clear ]'
  Write-Host '不带参数打开主菜单。/status 查看当前配置，/check 检查输入的 IP，/clear 确认后清除配置。'
  if ($mode -in '/?', '--help') { exit 0 }
  exit 2
}

$result = 0
$interactive = ![Console]::IsInputRedirected -and ![Console]::IsOutputRedirected
$redraw = $false
$invalidChoice = $false
while ($true) {
  if ($redraw) { [Console]::Clear() }
  $redraw = $interactive
  Write-Host $banner
  Write-Host '  1. 配置或更新 tvhub.home'
  Write-Host '  2. 清除本机的 tvhub.home 配置'
  Write-Host '  3. 查看当前配置和连接状态'
  Write-Host '  0. 退出'
  if ($invalidChoice) { Write-Host '请选择 0、1、2、3 或输入服务器 IPv4 地址。' -ForegroundColor Yellow }
  Write-Host '请选择操作，也可直接输入服务器 IPv4 地址 ' -NoNewline
  $choice = [Console]::ReadLine()
  if ($null -eq $choice) { exit $result }
  $choice = $choice.Trim()
  if ($choice -eq '0') { exit 0 }
  $invalidChoice = $choice -and $choice -notin '1','2','3' -and !$choice.Contains('.')
  if (!$choice -or $invalidChoice) { continue }
  $addressInput = if ($choice.Contains('.')) { $choice }
  $result = Invoke-TVHubAction $addressInput ($choice -eq '2') ($choice -eq '3')
  Write-Host
  if ($interactive) {
    Write-Host '按任意键返回主菜单…' -NoNewline
    [void][Console]::ReadKey($true)
  }
}
