param([ValidateSet('Check', 'Restart')] [string]$Mode = 'Restart')

$ErrorActionPreference = 'Stop'
$env:PSModulePath = Join-Path $PSHOME 'Modules'
$root = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $root 'start.cmd'
$preflight = [IO.Path]::GetFullPath((Join-Path $root 'node_modules\tsx\dist\preflight.cjs'))
$source = ' --require (?<loader>[a-z]:\\.+?\\node_modules\\tsx\\dist\\preflight\.cjs) --import \S+ src[/\\]server\.ts$'

function Get-TVHubServers {
    # Windows may give Node an 8.3 path while PowerShell uses the long directory name.
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
        ([string]$_.CommandLine).Trim().Replace('"', '') -match $source -and
            [IO.Path]::GetFullPath($Matches.loader) -eq $preflight
    }
}

function Get-TVHubTask {
    $task = Get-ScheduledTask -TaskPath '\' -TaskName TVHub -ErrorAction SilentlyContinue
    if ($task -and $task.Actions.Count -eq 1 -and $task.Actions.WorkingDirectory -eq $root -and
        $task.Actions.Arguments -match ('(?:^|[\s"])' + [regex]::Escape($entry) + '(?=[\s"]|$)')) {
        return $task
    }
}

function Get-TVHubListeners {
    Get-NetTCPConnection -State Listen | Where-Object { $_.LocalAddress -in '0.0.0.0','127.0.0.1' }
}

function Stop-TVHubServer($server) {
    $process = Get-Process -Id $server.ProcessId -ErrorAction SilentlyContinue
    if (!$process) { return }
    # CIM stores microseconds. Never stop a different process that reused the PID.
    if ([Math]::Abs($process.StartTime.Ticks - $server.CreationDate.Ticks) -ge 10) {
        throw 'Server PID was reused. Check the running instance.'
    }
    Write-Host "Stopping TVHub PID $($process.Id)"
    Stop-Process -InputObject $process -Force
    if (!$process.WaitForExit(5000)) { throw 'The previous TVHub process is still running.' }
}

function Wait-TVHubReady($previous, $port, $started) {
    $deadline = [DateTime]::UtcNow.AddSeconds(45)
    do {
        Start-Sleep -Milliseconds 500
        $servers = @(Get-TVHubServers)
        if ($servers.Count -gt 1) { throw 'Multiple TVHub servers found after restart.' }
        if (!$servers.Count) { continue }
        $server = $servers[0]
        $owner = $server.ProcessId
        if ($owner -in $previous -or $server.CreationDate -lt $started) {
            throw "PID $owner is not a new TVHub instance."
        }
        $bound = @(Get-TVHubListeners | Where-Object { $_.OwningProcess -eq $owner })
        if (!$bound.Count) { continue }
        if ($bound.Count -ne 1 -or ($port -and $bound[0].LocalPort -ne $port)) {
            throw "Unexpected listening port for TVHub PID $owner. Check PORT."
        }
        $port = $bound[0].LocalPort
        $url = "http://127.0.0.1:$port/"
        try {
            $status = Invoke-RestMethod -Uri ($url + 'api/status') -TimeoutSec 2 -MaximumRedirection 0
        } catch { continue }
        if ($status.service -ne 'TVHub' -or $status.api -lt 2) { continue }
        $after = @(Get-TVHubListeners | Where-Object { $_.LocalPort -eq $port })
        if ($after.Count -ne 1 -or $after[0].OwningProcess -ne $owner) {
            throw "Port $port changed owner during verification."
        }
        Write-Host "TVHub is ready at $url (new PID $owner)"
        return
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'Timed out waiting for a new TVHub process, its listening port and /api/status.'
}

function Restart-TVHub {
    foreach ($file in 'dist\index.html','node_modules\.bin\tsx.cmd','node_modules\tsx\dist\preflight.cjs',
                      'src\catalog-worker.cjs','start.cmd','src\server.ts') {
        if (!(Test-Path -LiteralPath (Join-Path $root $file) -PathType Leaf)) { throw "Missing $file" }
    }
    $task = Get-TVHubTask
    if ($task.State -eq 'Disabled') { throw 'The matching TVHub task is disabled.' }
    $old = @(Get-TVHubServers)
    $previous = @($old | ForEach-Object { $_.ProcessId })
    $listeners = @(Get-TVHubListeners | Where-Object { $_.OwningProcess -in $previous })
    if ($listeners.Count -gt 1) { throw 'Multiple listening ports in this folder. No changes made.' }
    $port = $null
    if ($listeners.Count) { $port = $listeners[0].LocalPort }
    if ($task) {
        Write-Host "TVHub scheduled task ($($task.State)) in $root"
    } elseif ($port) {
        Write-Host "Manual TVHub in $root"
    } else {
        throw 'No matching task or running TVHub in this folder. Check permissions or use start.cmd.'
    }
    if ($port) { Write-Host "Port $port, existing PID(s): $previous" }
    if ($task.State -eq 'Running' -and !$old.Count) {
        if ($Mode -eq 'Check') {
            Write-Warning 'Task configuration matches. Cannot inspect the server PID. Run as administrator to restart.'
            return
        }
        throw 'Cannot identify the task server. Run restart.cmd as administrator.'
    }
    if ($Mode -eq 'Check') { return }
    if ($task.State -eq 'Running') {
        Stop-ScheduledTask -InputObject $task
        for ($n = 0; $n -lt 50; $n++) {
            if ((Get-TVHubTask).State -eq 'Ready') { break }
            Start-Sleep -Milliseconds 200
        }
        if ($n -eq 50) { throw 'The TVHub scheduled task did not stop.' }
    }

    # Task Scheduler may stop only the command wrapper, leaving the Node server alive.
    foreach ($server in $old) { Stop-TVHubServer $server }
    if (Get-TVHubServers) { throw 'A TVHub server is still running in this folder.' }
    if ($port -and (Get-TVHubListeners | Where-Object { $_.LocalPort -eq $port })) {
        throw "Port $port is still occupied. No new server launched."
    }

    $started = Get-Date
    if ($task) {
        Start-ScheduledTask -InputObject $task
    } else {
        $env:PORT = [string]$port
        if ($listeners[0].LocalAddress -eq '127.0.0.1') { $env:TVHUB_LOCAL_ONLY = '1' }
        Start-Process -FilePath $entry -WorkingDirectory $root -WindowStyle Hidden
    }
    Wait-TVHubReady $previous $port $started
}

try { Restart-TVHub }
catch { Write-Host $_.Exception.Message -ForegroundColor Red; exit 1 }
