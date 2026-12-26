$base = $env:TVHUB_UPDATE_TEST
$installed = Join-Path $base 'TVHub'
$fixture = Join-Path $base 'release'
$source = Join-Path $fixture 'TVHub'
$archive = Join-Path $base 'fixture.zip'
$target = 'v1.0.10'

function Write-Fixture($dir, $file, $value) {
    $path = Join-Path $dir $file
    [IO.Directory]::CreateDirectory((Split-Path $path)) | Out-Null
    [IO.File]::WriteAllText($path, $value)
}

function Assert-File($file, $expected) {
    if ([IO.File]::ReadAllText((Join-Path $installed $file)) -cne $expected) { throw "Wrong contents of $file" }
}

function Get-LatestTag { return $target }
function Save-Asset($tag, $name, $destination, $timeout) {
    if ($tag -ne 'v1.0.10') { throw 'Unexpected download' }
    if ($name.EndsWith('.sha256')) {
        $hash = (Get-FileHash -LiteralPath $archive).Hash
        if ($corrupt) { $hash = '0' * 64 }
        [IO.File]::WriteAllText($destination, "$hash  TVHub-v1.0.10-Windows-x64-Lite.zip")
    } else {
        [IO.File]::Copy($archive, $destination)
    }
}

function Assert-Update($action, $expected) {
    $result = Invoke-PortableUpdate $installed $action
    if ($result -ne $expected) { throw "$action returned $result instead of $expected" }
    Assert-File 'data\tvhub.db' 'original'
    Assert-File 'downloads\movie.mp4' 'original'
    Assert-File 'seed.db' 'original'
    if (Get-ChildItem -LiteralPath $installed -Force -Filter '.tvhub-*') { throw 'Update files left behind' }
}

foreach ($file in 'runtime\node.exe','runtime\ffmpeg.exe','runtime\ffprobe.exe','runtime\server.cjs',
                  'runtime\catalog-worker.cjs','dist\index.html','licenses\NOTICE.txt','stop.cmd','update.cmd',
                  'update.ps1','data\tvhub.db','downloads\movie.mp4','seed.db') {
    Write-Fixture $installed $file 'original'
    Write-Fixture $source $file 'new'
}
Write-Fixture $installed 'README.txt' 'TVHub v1.0.9 Windows'
Write-Fixture $installed 'start.cmd' 'set "PORT=3100"'
Write-Fixture $source 'README.txt' 'TVHub v1.0.10 Windows'
Write-Fixture $source 'start.cmd' 'new "PORT=3000"'
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($fixture, $archive)

Assert-Update Check 0
Assert-File 'runtime\server.cjs' 'original'
$corrupt = $true
Assert-Update Startup 1
Assert-File 'runtime\server.cjs' 'original'
$corrupt = $false
$busy = [IO.File]::OpenRead((Join-Path $installed 'stop.cmd'))
try { Assert-Update Install 1 } finally { $busy.Dispose() }
Assert-File 'runtime\server.cjs' 'original'
Assert-File 'dist\index.html' 'original'
Assert-Update Startup 0
Assert-File 'runtime\server.cjs' 'new'
Assert-File 'start.cmd' 'new "PORT=3100"'
$corrupt = $true
Assert-Update Install 0
$target = 'v1.0.2'
Assert-Update Install 0
Assert-File 'README.txt' 'TVHub v1.0.10 Windows'
