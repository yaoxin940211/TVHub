import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('Windows 便携版升级、版本判断、校验、文件占用回滚和数据保留', {
  skip: process.platform !== 'win32',
}, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tvhub update-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference = 'Stop'
     . ([scriptblock]::Create([IO.File]::ReadAllText("$pwd/packaging/update.ps1")))
     & ([scriptblock]::Create([IO.File]::ReadAllText("$pwd/test/portable-update.ps1")))`,
  ], { stdio: 'inherit', env: { ...process.env, TVHUB_UPDATE_TEST: root } })
})
