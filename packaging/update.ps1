param(
    [ValidateSet('Check', 'Install', 'Startup', 'Web')] [string]$Mode = 'Install',
    [int]$ServerId,
    [string]$ExpectedTag,
    [guid]$RequestId
)

$ErrorActionPreference = 'Stop'
# Use Windows PowerShell's own modules even when launched from a PowerShell 7 terminal.
$env:PSModulePath = Join-Path $PSHOME 'Modules'
$releases = 'https://github.com/yaoxin940211/TVHub/releases'
$curl = Join-Path $env:SystemRoot 'System32\curl.exe'

function Get-InstalledTag($folder) {
    # Older portable releases already include the tag in the first line.
    $line = Get-Content -LiteralPath (Join-Path $folder 'README.txt') -Encoding UTF8 -TotalCount 1
    if ($line -cnotmatch '^TVHub (v\d+\.\d+\.\d+(?:-[\w.-]+)?)\s') {
        throw '无法从 README.txt 确认便携版版本。'
    }
    return $Matches[1]
}

function Get-LatestTag {
    $url = & $curl -q -fsSI --max-time 5 -o NUL -w '%{redirect_url}' "$releases/latest"
    if ($LASTEXITCODE -or $url -cnotmatch ('^' + [regex]::Escape($releases) + '/tag/(v\d+\.\d+\.\d+)$')) {
        throw '无法获取 GitHub 最新稳定版。'
    }
    return $Matches[1]
}

function Save-Asset($tag, $name, $destination, $timeout) {
    & $curl -q -fsSL --proto '=https' --connect-timeout 10 --max-time $timeout --output $destination "$releases/download/$tag/$name"
    if ($LASTEXITCODE) { throw "下载失败 $name" }
}

function Get-VerifiedPackage($tag, $work) {
    $name = "TVHub-$tag-Windows-x64-Lite.zip"
    $zip = Join-Path $work $name
    Save-Asset $tag "$name.sha256" "$zip.sha256" 20
    $checksum = [IO.File]::ReadAllText("$zip.sha256").Trim()
    if ($checksum -notmatch ('^([a-fA-F0-9]{64})  ' + [regex]::Escape($name) + '$')) {
        throw '校验文件格式或包名错误。'
    }
    $expected = $Matches[1]
    Write-Host "正在下载 $name，请勿关闭窗口。"
    Save-Asset $tag $name $zip 900
    if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $expected) {
        throw '安装包 SHA-256 校验失败。'
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $work)
    $app = Join-Path $work 'TVHub'
    if ((Get-InstalledTag $app) -cne $tag) { throw '安装包版本不匹配。' }
    foreach ($file in 'runtime\node.exe','runtime\ffmpeg.exe','runtime\ffprobe.exe','runtime\server.cjs',
                      'runtime\catalog-worker.cjs','dist\index.html','licenses\NOTICE.txt','start.cmd','stop.cmd',
                      'update.cmd','update.ps1') {
        if (![IO.File]::Exists((Join-Path $app $file))) { throw "安装包缺少 $file" }
    }
    return $app
}

function Assert-ServerStopped($root) {
    $node = Join-Path $root 'runtime\node.exe'
    if (Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $node }) {
        throw '请先用 stop.cmd 停止本目录的 TVHub。'
    }
}

function Start-PortableServer($root) {
    # Inherit PORT and the original environment. Do not run the startup update a second time.
    $node = Join-Path $root 'runtime\node.exe'
    $child = Start-Process -FilePath $node -WorkingDirectory $root -WindowStyle Hidden -PassThru `
        -ArgumentList '--disable-warning=ExperimentalWarning .\runtime\server.cjs'
    if ($child.WaitForExit(3000)) { throw '服务启动失败。' }
}

function Install-PackageFiles($root, $app, $backup, $restart = $false) {
    Assert-ServerStopped $root
    # The documented customization of start.cmd is the default port.
    $start = [IO.File]::ReadAllText((Join-Path $root 'start.cmd'))
    $launcher = Join-Path $app 'start.cmd'
    $incoming = [IO.File]::ReadAllText($launcher)
    if ($start -match '"PORT=(\d+)"') {
        $incoming = $incoming.Replace('"PORT=3000"', ('"PORT=' + $Matches[1] + '"'))
        [IO.File]::WriteAllText($launcher, $incoming)
    }
    $files = @('runtime','dist','licenses','stop.cmd','update.ps1','update.cmd','README.txt')
    if ($incoming -cne $start) { $files += 'start.cmd' }
    $undo = [Collections.Stack]::new()
    [IO.Directory]::CreateDirectory($backup) | Out-Null
    try {
        foreach ($name in $files) {
            $current = Join-Path $root $name
            $old = Join-Path $backup $name
            $new = Join-Path $app $name
            if (Test-Path -LiteralPath $current) {
                Move-Item -LiteralPath $current -Destination $old
                $undo.Push(@($old, $current))
            }
            Move-Item -LiteralPath $new -Destination $current
            $undo.Push(@($current, $new))
        }
        if ($restart) { Start-PortableServer $root }
    } catch {
        while ($undo.Count) {
            $pair = $undo.Pop()
            Move-Item -LiteralPath $pair[0] -Destination $pair[1]
        }
        [IO.Directory]::Delete($backup)
        throw
    }
    [IO.Directory]::Move($backup, (Join-Path (Split-Path $app) 'previous'))
}

function Wait-ForServerExit($root, $serverId) {
    $server = Get-Process -Id $serverId -ErrorAction Stop
    if ($server.Path -ne (Join-Path $root 'runtime\node.exe')) { throw '服务进程不匹配。' }
    $null = $server.Handle
    # Only the requesting server can decide to shut down. Never kill a process by PID.
    $signal = Join-Path $root "data\.upgrade-$RequestId"
    [IO.File]::WriteAllText($signal, 'ready')
    try {
        if (!$server.WaitForExit(30000)) { throw '等待服务停止超时。' }
    } finally {
        [IO.File]::Delete($signal)
    }
}

function Invoke-PortableUpdate($root, $mode, $serverId, $expectedTag) {
    $backup = Join-Path $root '.tvhub-rollback'
    $lock = $null
    $work = $null
    $stopped = $false
    try {
        $lock = [IO.FileStream]::new((Join-Path $root '.tvhub-update.lock'), [IO.FileMode]::OpenOrCreate,
            [IO.FileAccess]::ReadWrite, [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose)
        if (Test-Path -LiteralPath $backup) { throw '上次升级中断，请先检查 .tvhub-rollback 中的旧版文件。' }
        if (![IO.File]::Exists((Join-Path $root 'runtime\server.cjs'))) { throw '请在 Windows 便携版目录中运行。' }
        $current = Get-InstalledTag $root
        $latest = Get-LatestTag
        if ($mode -eq 'Web' -and $latest -cne $expectedTag) { throw '最新版本已变化，请重新检查。' }
        Write-Host "TVHub 本机 $current，GitHub 最新稳定版 $latest"
        $version = [version]($current.Substring(1).Split('-')[0])
        $remote = [version]$latest.Substring(1)
        if ($remote -lt $version -or ($remote -eq $version -and !$current.Contains('-'))) {
            Write-Host '无需升级。'
            return 0
        }
        if ($mode -eq 'Check') { return 0 }
        if ($mode -ne 'Web') { Assert-ServerStopped $root }
        $work = Join-Path $root ('.tvhub-update-' + [guid]::NewGuid().ToString('N'))
        [IO.Directory]::CreateDirectory($work) | Out-Null
        $app = Get-VerifiedPackage $latest $work
        if ($mode -eq 'Web') {
            Wait-ForServerExit $root $serverId
            $stopped = $true
        }
        Install-PackageFiles $root $app $backup $stopped
        $stopped = $false
        if ($mode -eq 'Web') { return 0 }
        Write-Host "已升级到 $latest，保留原有数据和下载。"
        return 0
    } catch {
        if ($stopped -and !(Test-Path -LiteralPath $backup)) {
            Assert-ServerStopped $root
            Start-PortableServer $root
            return 1
        }
        Write-Host "升级失败，$($_.Exception.Message)"
        if (!$lock -or (Test-Path -LiteralPath $backup)) { return 2 }
        if ($mode -eq 'Startup') { Write-Host '继续启动本地版本。' }
        return 1
    } finally {
        if ($work -and !(Test-Path -LiteralPath $backup)) {
            try { [IO.Directory]::Delete($work, $true) }
            catch { Write-Warning "临时目录未清理 $work" }
        }
        if ($lock) { $lock.Dispose() }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    exit (Invoke-PortableUpdate $PSScriptRoot $Mode $ServerId $ExpectedTag)
}
