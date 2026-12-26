import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('Windows 域名脚本查看连接、更新 IP、切换端口、清除配置并在验证失败时回滚', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'tvhub home-'))
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 3 }))
  const hosts = join(cwd, 'hosts')
  const rule = join(cwd, 'rule')
  const mutex = 'TVHub.Home.Test.' + process.pid
  // Run the real CMD and file replacement against a temporary hosts file only.
  const mocks = String.raw`
function Get-NetIPAddress { [pscustomobject]@{IPAddress='192.168.1.5'} }
function Get-NetTCPConnection { [pscustomobject]@{LocalAddress=$env:listener} }
function Get-Service { [pscustomobject]@{Status=$env:helper} }
function Start-Sleep {}
function Invoke-MockElevation($FilePath, $ArgumentList, $Verb, [switch]$Wait, [switch]$PassThru) {
  if ($Verb -ne 'RunAs' -or !$Wait -or !$PassThru) { throw 'unexpected elevation request' }
  if ($env:elevate -eq 'cancel') { throw [ComponentModel.Win32Exception]::new(1223) }
  if ($env:elevate -eq 'changed') { $env:listener = '0.0.0.0' }
  if ($env:elevate -eq 'changedRule') { [IO.File]::WriteAllText($env:ruleFile, '192.168.1.88 3000') }
  '' | & $FilePath @ArgumentList | Out-Host
  [pscustomobject]@{ExitCode=$LASTEXITCODE}
}
function Mock-Netsh {
  $global:LASTEXITCODE = 0
  $old = [IO.File]::ReadAllText($env:ruleFile)
  $action = $args[2]
  if ($action -eq 'show' -and $env:failNextRead) {
    $env:failNextRead = ''
    throw 'simulated verification failure'
  }
  if ($action -eq 'show') {
    if ($old) { "127.0.0.2 80 $old" }
    if ($env:wildcard) { '0.0.0.0 80 192.168.1.9 9000' }
    return
  }
  if ($env:failure -eq 'rule') { $global:LASTEXITCODE = 1; return }
  if ($env:failure -eq 'unchanged') { return }
  if ($action -eq 'delete') {
    [IO.File]::WriteAllText($env:ruleFile, '')
    if ($env:failure -eq 'clear') { $env:failNextRead = '1' }
    return
  }
  if (($action -eq 'add') -eq [bool]$old) { throw 'wrong rule operation' }
  $address = ($args -like 'connectaddress=*') -replace '^connectaddress=', ''
  [IO.File]::WriteAllText($env:ruleFile, "$address 3000")
  if ($env:failure -eq 'partial' -and $address -eq '192.168.1.11') { $global:LASTEXITCODE = 1 }
  if ($env:failure -eq 'concurrent' -and $address -eq '192.168.1.11') {
    [IO.File]::AppendAllText($env:hostsFile, '# updated elsewhere')
  }
}
function Mock-Curl {
  if ($env:offline) { throw 'clear must not contact the server' }
  $global:LASTEXITCODE = 0
  $phase = if ($args -contains '-H') { 'preflight' } else { 'verify' }
  if ($env:requests) { Add-Content -LiteralPath $env:requests -Value $args[-1] -Encoding Ascii }
  if ($phase -eq $env:failure) { return '{}' }
  if ($phase -eq 'verify' -and $env:transient) { $env:transient = ''; return '{}' }
  $local = $here
  if ($env:failure -eq 'malformed') { $local = 'false' }
  @{service='TVHub';local=$local} | ConvertTo-Json -Compress
  if ($args -contains '--write-out') {
    $remote = ([uri]$args[-1]).Host
    if ($phase -eq 'verify') {
      $remote = ([IO.File]::ReadAllText($env:hostsFile) -split '\r?\n' |
        Where-Object { $_ -match ' tvhub\.home' } | Select-Object -First 1) -replace ' .*', ''
      if ($env:failure -eq 'stale') { $remote = '192.168.1.99' }
    }
    "200 $remote"
  }
}
`
  const script = readFileSync('tvhub-home.cmd', 'utf8')
    .replace(/^# PowerShell\r?\n/m, '# PowerShell\n' + mocks)
    .replace(/\$file = Join-Path .*/, '$file = $env:hostsFile')
    .replace(/\$netsh = Join-Path .*/, "$netsh = 'Mock-Netsh'")
    .replace(/\$curl = Join-Path .*/, "$curl = 'Mock-Curl'")
    .replace(/if \(!\$user.IsInRole.*/, 'if ($env:elevate -and !$child) {')
    .replace('Start-Process -FilePath', 'Invoke-MockElevation -FilePath')
    .replace('Global\\TVHub.Home.Setup', mutex)
  assert.doesNotMatch(script, /drivers\\etc|netsh\.exe|\\curl\.exe|IsInRole|Start-Process|Global\\TVHub/i)
  writeFileSync(join(cwd, 'tvhub-home.cmd'), script.replace(/\r?\n/g, '\r\n'))

  const old = '192.168.1.10'
  const next = '192.168.1.11'
  const legacy = '127.0.0.2 tvhub.home'
  const prefix = '\ufeff# 本地配置\n127.0.0.1 localhost\r\n'
  const direct = (ip) => ip + ' tvhub.home # TVHub'
  const proxy = (ip) => legacy + ' # TVHub proxy=' + ip
  const run = (entry, previous, options = {}) => {
    const { busy = false, failure = '', check = false, conflict = false, clear, menu = false } = options
    const args = check ? ['/check'] : clear !== undefined && !menu ? ['/clear'] : []
    const input = options.input ?? (clear === undefined ? (menu ? '1\r\n' : '') + next : (menu ? '2\r\n' : '') + clear)
    writeFileSync(hosts, prefix + entry + '\r\n')
    writeFileSync(rule, previous)
    const result = spawnSync('cmd.exe', ['/d', '/c', 'tvhub-home.cmd', ...args], {
      cwd, encoding: 'utf8', input: input + '\r\n', timeout: 15000, windowsHide: true,
      env: {
        ...process.env, hostsFile: hosts, ruleFile: rule, failure,
        helper: 'Running', ...options.env,
        offline: clear !== undefined ? '1' : '',
        listener: busy ? '0.0.0.0' : previous ? '127.0.0.2' : '',
      },
    })
    assert.ifError(result.error)
    assert.equal(result.status, failure || conflict ? 1 : 0, result.stdout + result.stderr)
    if (options.output) assert.match(result.stdout, options.output)
    assert.doesNotMatch(result.stdout, /按任意键返回主菜单|\x1b\[/)
    if (failure === 'verify' || failure === 'clear') assert.match(result.stdout, /已恢复原配置/)
    if (clear !== undefined) assert.doesNotMatch(result.stdout, /请输入 TVHub 服务电脑|连接目标/)
    const content = readFileSync(hosts, 'utf8')
    assert.ok(content.startsWith(prefix))
    return [content.slice(prefix.length), readFileSync(rule, 'utf8')]
  }
  const state = (entry, target = '') => [entry + '\r\n', target && target + ' 3000']
  const before = old + ' 3000'
  await t.test('旧版未标记的域名与非 TVHub 转发共存时不接管', () => {
    assert.deepEqual(run(legacy, old + ' 8000', { conflict: true }), [legacy + '\r\n', old + ' 8000'])
  })
  await t.test('端口转发不可用时仍能直连', () => {
    for (const env of [{ helper: 'Stopped' }, { wildcard: '1' }]) {
      assert.deepEqual(run(direct(old), '', { env }), state(direct(next)))
    }
  })
  await t.test('检查实际连接 IP 与状态字段类型，防止误报成功', () => {
    for (const failure of ['stale', 'malformed']) {
      assert.deepEqual(run(direct(old), '', { busy: true, failure }), state(direct(old)))
    }
  })
  await t.test('跳过无效地址，识别服务电脑本机', () => {
    const input = ['1', '::1', '127.1', '0.0.0.0', '127.0.0.2', '192.0.2.1', ' 192.168.1.5 '].join('\r\n')
    const requests = join(cwd, 'local-requests')
    assert.deepEqual(run(direct(old), '', { busy: true, input, env: { requests } }), state(direct('127.0.0.1')))
    assert.deepEqual(readFileSync(requests, 'utf8').trim().split(/\r?\n/), [
      'http://127.0.0.1:3000/api/status', 'http://tvhub.home:3000/api/status',
    ])
  })
  await t.test('切换期间短暂无法访问时重试', () => {
    assert.deepEqual(run(legacy, before, { env: { transient: '1' } }), state(proxy(next), next))
  })
  await t.test('转发写入失败或 hosts 被其他程序修改时保护用户数据', () => {
    assert.deepEqual(run(legacy, before, { failure: 'rule' }), state(legacy, old))
    assert.deepEqual(run(legacy, before, { failure: 'concurrent' }), [legacy + '\r\n# updated elsewhere', before])
    assert.deepEqual(run(legacy, before, { busy: true, failure: 'unchanged' }), state(legacy, old))
    assert.deepEqual(run(legacy, before, { failure: 'partial' }), state(legacy, old))
  })
  await t.test('授权只确认一次，授权取消、转发或端口变化时停止写入', () => {
    assert.deepEqual(run(legacy, before, { env: { elevate: 'yes' } }), state(proxy(next), next))
    assert.deepEqual(run(proxy(old), before, { clear: 'Y', env: { elevate: 'yes' } }), ['', ''])
    const cancel = { conflict: true, env: { elevate: 'cancel' }, output: /取消管理员授权/ }
    assert.deepEqual(run(legacy, before, cancel), state(legacy, old))
    const changed = { conflict: true, env: { elevate: 'changed' }, output: /授权期间配置已变化/ }
    assert.deepEqual(run(legacy, before, changed), state(legacy, old))
    const changedRule = { ...changed, clear: 'Y', env: { elevate: 'changedRule' } }
    assert.deepEqual(run(proxy(old), before, changedRule), state(proxy(old), '192.168.1.88'))
  })
  await t.test('另一个窗口正在写配置时不覆盖', () => {
    writeFileSync(hosts, prefix + legacy)
    writeFileSync(rule, before)
    const hold = "$lock = [Threading.Mutex]::new($true, $env:mutex); " +
      "try { $env:nextIP | & .\\tvhub-home.cmd; exit $LASTEXITCODE } finally { $lock.ReleaseMutex(); $lock.Dispose() }"
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', hold], {
      cwd, encoding: 'utf8', timeout: 15000, windowsHide: true,
      env: { ...process.env, hostsFile: hosts, ruleFile: rule, helper: 'Running', mutex, nextIP: next },
    })
    assert.ifError(result.error)
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.equal(readFileSync(hosts, 'utf8'), prefix + legacy)
    assert.equal(readFileSync(rule, 'utf8'), before)
  })
  await t.test('缺少 hosts 时创建，验证失败还原，保留原文件编码与末行', () => {
    const configure = (initial, failure = '') => {
      if (existsSync(hosts)) unlinkSync(hosts)
      if (initial !== null) writeFileSync(hosts, initial)
      writeFileSync(rule, '')
      const result = spawnSync('cmd.exe', ['/d', '/c', 'tvhub-home.cmd'], {
        cwd, encoding: 'utf8', input: next + '\r\n', timeout: 15000, windowsHide: true,
        env: { ...process.env, hostsFile: hosts, ruleFile: rule, listener: '0.0.0.0', failure },
      })
      assert.ifError(result.error)
      assert.equal(result.status, failure ? 1 : 0, result.stdout + result.stderr)
      return existsSync(hosts) ? readFileSync(hosts) : null
    }
    assert.equal(configure(null, 'verify'), null)
    assert.equal(configure(null).toString(), direct(next) + '\r\n')
    const raw = Buffer.from([35, 32, 0xb2, 0xe2, 0xca, 0xd4])
    assert.equal(configure(raw).includes(raw), true)
    const wide = Buffer.from('\ufeff127.0.0.1 localhost\r\n', 'utf16le')
    assert.deepEqual(configure(wide, 'unsupported'), wide)
  })
  await t.test('命令行拒绝混用选项，退出时还原控制台编码', () => {
    const help = spawnSync('cmd.exe', ['/d', '/c', 'chcp & call tvhub-home.cmd --help & chcp'], {
      cwd, encoding: 'utf8', windowsHide: true, timeout: 10000,
    })
    assert.ifError(help.error)
    assert.equal(help.status, 0)
    assert.match(help.stdout, /(\d+)\r?\n.*\/check.*\/clear.*\1\s*$/s)
    const invalid = spawnSync('cmd.exe', ['/d', '/c', 'tvhub-home.cmd', '/clear', '/status'], {
      cwd, encoding: 'utf8', input: 'Y\r\n', windowsHide: true, timeout: 10000,
    })
    assert.ifError(invalid.error)
    assert.equal(invalid.status, 2)
    assert.match(invalid.stdout, /用法/)
  })
  assert.deepEqual(run(legacy, before, { menu: true }), state(proxy(next), next))
  assert.deepEqual(run(proxy(old), before), state(proxy(next), next))
  assert.deepEqual(run(direct(old), '', { busy: true }), state(direct(next)))
  assert.deepEqual(run(direct(old), ''), state(proxy(next), next))
  assert.deepEqual(run(proxy(next), next + ' 3000'), state(proxy(next), next))
  assert.deepEqual(run(proxy(old), before, { busy: true }), state(direct(next)))
  assert.deepEqual(run(legacy, before, { check: true }), state(legacy, old))
  assert.deepEqual(run(legacy, before, { failure: 'preflight' }), state(legacy, old))
  assert.deepEqual(run(legacy, before, { failure: 'verify' }), state(legacy, old))
  assert.deepEqual(run(direct(old), '', { failure: 'verify' }), state(direct(old)))
  assert.deepEqual(run(direct(old), '', { busy: true, failure: 'verify' }), state(direct(old)))
  assert.deepEqual(run(proxy(old), before, { busy: true, failure: 'verify' }), state(proxy(old), old))
  const manual = old + ' tvhub.home'
  assert.deepEqual(run(manual, '', { conflict: true }), state(manual))
  assert.deepEqual(run(next + ' tvhub.home', ''), state(next + ' tvhub.home'))
  const duplicate = direct(next) + '\r\n' + manual
  assert.deepEqual(run(duplicate, '', { conflict: true, output: /多条/ }), state(duplicate))
  assert.deepEqual(run(proxy(old), '192.168.1.99 3000'), state(direct(next), '192.168.1.99'))

  const clear = { clear: 'Y' }
  assert.deepEqual(run(proxy(old), before, { ...clear, menu: true }), ['', ''])
  assert.deepEqual(run(legacy, before, clear), ['', ''])
  assert.deepEqual(run(direct(old), '', clear), ['', ''])
  assert.deepEqual(run(proxy(old), before, { clear: '' }), state(proxy(old), old))
  assert.deepEqual(run(proxy(old), before, { ...clear, failure: 'clear' }), state(proxy(old), old))
  assert.deepEqual(run(manual, '', { ...clear, conflict: true }), state(manual))
  assert.deepEqual(run('', '', clear), state(''))
  assert.deepEqual(run('', before, clear), state('', old))
  assert.deepEqual(run(proxy(old), '192.168.1.99 3000', clear), ['', '192.168.1.99 3000'])
  const shared = '127.0.0.2 other.home\r\n'
  assert.deepEqual(run(shared + proxy(old), before, clear), [shared, before])

  const requests = join(cwd, 'requests')
  const view = (entry, previous, { menu = false, failure = '', ok = true } = {}) => {
    writeFileSync(hosts, prefix + entry)
    writeFileSync(rule, previous)
    writeFileSync(requests, '')
    const result = spawnSync('cmd.exe', ['/d', '/c', 'tvhub-home.cmd', ...(menu ? [] : ['/status'])], {
      cwd, encoding: 'utf8', input: menu ? '3\r\n' : '', timeout: 15000, windowsHide: true,
      env: { ...process.env, hostsFile: hosts, ruleFile: rule, failure, requests },
    })
    assert.ifError(result.error)
    assert.equal(result.status, ok ? 0 : 1, result.stdout + result.stderr)
    assert.doesNotMatch(result.stdout, /请输入 TVHub 服务电脑|管理员权限/)
    assert.equal(readFileSync(hosts, 'utf8'), prefix + entry)
    assert.equal(readFileSync(rule, 'utf8'), previous)
    return result.stdout
  }
  const calls = () => readFileSync(requests, 'utf8').trim().split(/\r?\n/)
  const forwarded = view(proxy(old), before, { menu: true })
  assert.match(forwarded, /127\.0\.0\.2:80 -> 192\.168\.1\.10:3000/)
  assert.match(forwarded, /服务连接\s+正常\s+域名访问\s+正常/)
  assert.deepEqual(calls(), ['http://' + old + ':3000/api/status', 'http://tvhub.home/api/status'])
  assert.match(view(direct(old), ''), /http:\/\/tvhub\.home:3000\//)
  assert.deepEqual(calls(), ['http://' + old + ':3000/api/status', 'http://tvhub.home:3000/api/status'])
  assert.match(view(direct('127.0.0.1'), ''), /127\.0\.0\.1:3000（本机）/)
  assert.match(view(legacy, before, { ok: false, failure: 'verify' }), /服务连接\s+正常\s+域名访问\s+异常/)
  assert.match(view(direct(old), '', { ok: false, failure: 'preflight' }), /服务连接\s+异常/)
  assert.match(view(proxy(old), next + ' 3000', { ok: false }), /当前转发目标与原配置/)
  assert.match(view(proxy(old), '', { ok: false }), /缺少 127\.0\.0\.2:80/)
  assert.match(view(legacy, old + ' 8000', { ok: false }), /192\.168\.1\.10:8000/)
  assert.equal(readFileSync(requests, 'utf8'), '')
  assert.match(view('', '', { ok: false }), /尚未配置/)

  // Record console events so the test can check screen boundaries without a real terminal.
  const interactive = script
    .replace(/\[Console\]::Is(?:Input|Output)Redirected/g, '$false')
    .replace('[void][Console]::ReadKey($true)', "Write-Host '<key>'")
    .replace('[Console]::Clear()', "Write-Host '<clear>'")
  writeFileSync(join(cwd, 'menu.cmd'), interactive.replace(/\r?\n/g, '\r\n'))
  writeFileSync(hosts, prefix)
  writeFileSync(rule, '')
  const session = spawnSync('cmd.exe', ['/d', '/c', 'menu.cmd'], {
    cwd, encoding: 'utf8', timeout: 15000, windowsHide: true,
    input: ['', '9', '3', '1', '', '1', next, '3', '2', 'N', '2', 'Y', '3', '0', '1', old, ''].join('\r\n'),
    env: { ...process.env, hostsFile: hosts, ruleFile: rule, listener: '0.0.0.0' },
  })
  assert.ifError(session.error)
  assert.equal(session.status, 0, session.stdout + session.stderr)
  const screens = session.stdout.split('<clear>').map((screen) => screen.trim())
  assert.equal(screens.length, 10, session.stdout)
  for (const screen of screens) assert.match(screen, /^TVHub\s+tvhub\.home\s+1\. 配置或更新/)
  for (const screen of screens.slice(2, -1)) assert.match(screen, /按任意键返回主菜单…<key>$/)
  assert.match(screens[2], /请选择 0、1、2、3.*尚未配置/s)
  assert.match(screens[3], /已取消。/)
  assert.match(screens[4], /配置成功/)
  assert.match(screens[5], /192\.168\.1\.11:3000.*域名访问\s+正常/s)
  assert.match(screens[6], /已取消，未修改配置。/)
  assert.match(screens[7], /已清除本机/)
  assert.match(screens[8], /尚未配置/)
  assert.doesNotMatch(screens[9], /<key>|尚未配置|请选择 0、1、2、3/)
  assert.equal(readFileSync(hosts, 'utf8'), prefix)
  assert.equal(readFileSync(rule, 'utf8'), '')
})
