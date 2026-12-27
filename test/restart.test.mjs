import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

test('Windows 源码启动仅从当前目录读取媒体端口段，环境变量优先', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'tvhub media-'))
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 3 }))
  for (const dir of ['dist', 'node_modules/.bin']) mkdirSync(join(cwd, dir), { recursive: true })
  for (const file of ['dist/index.html', 'node_modules/.bin/tsx.cmd']) writeFileSync(join(cwd, file), '')
  copyFileSync('start.cmd', join(cwd, 'start.cmd'))
  writeFileSync(join(cwd, 'npm.cmd'), '@echo ports=[%TVHUB_MEDIA_PORT_RANGES%]\r\n')
  function start(value = '') {
    const result = spawnSync('cmd.exe', ['/d', '/c', 'start.cmd'], {
      cwd, env: { ...process.env, TVHUB_MEDIA_PORT_RANGES: value },
      encoding: 'utf8', timeout: 10000, windowsHide: true,
    })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    return result.stdout
  }
  assert.ok(start().includes('ports=[]'))
  writeFileSync(join(cwd, 'media-ports.txt'), '35000-35999,36000-36999\r\n')
  assert.ok(start().includes('ports=[35000-35999,36000-36999]'))
  assert.ok(start('41000-41999,42000-42999').includes('ports=[41000-41999,42000-42999]'))
})

test('Windows 重启核对实例、端口和健康状态，清理计划任务遗留的服务进程', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'tvhub restart-'))
  const execute = (file, args) => {
    const result = spawnSync(file, args, { cwd, encoding: 'utf8', timeout: 60000, windowsHide: true })
    if (result.error) throw result.error
    assert.equal(result.status, 0, result.stdout + result.stderr)
    return result.stdout
  }
  const run = (...args) => execute('cmd.exe', ['/d', '/c', 'restart.cmd', ...args])
  const state = () => JSON.parse(readFileSync(join(cwd, 'state.json'), 'utf8'))
  t.after(async () => {
    try {
      const { port } = state()
      await fetch('http://127.0.0.1:' + port + '/end', { signal: AbortSignal.timeout(2000) })
    } catch {}
    await rm(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 })
  })
  for (const dir of ['src', 'dist', 'packaging', 'node_modules/.bin', 'node_modules/tsx/dist'])
    mkdirSync(join(cwd, dir), { recursive: true })
  for (const path of ['restart.cmd', 'packaging/restart.ps1'])
    copyFileSync(path, join(cwd, path))
  const preflight = 'node_modules\\tsx\\dist\\preflight.cjs'
  for (const path of ['src/catalog-worker.cjs', 'dist/index.html', 'node_modules/.bin/tsx.cmd', preflight, 'stop.cmd'])
    writeFileSync(join(cwd, path), '')
  writeFileSync(join(cwd, 'start.cmd'),
    '@echo off\r\nnode --require "%CD%\\' + preflight + '" --import node:fs src/server.ts\r\n')
  writeFileSync(join(cwd, 'src/server.ts'), `
    const http = require('node:http'), fs = require('node:fs')
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({service:'TVHub', api:2, pid:process.pid}))
      if (req.url === '/end') server.close()
    })
    server.listen(Number(process.env.PORT), '127.0.0.1', () => {
      fs.writeFileSync('state.json', JSON.stringify({port:server.address().port, pid:process.pid}))
    })
  `)
  const old = spawn(process.execPath, ['--require', join(cwd, preflight), '--import', 'node:fs', 'src/server.ts'], {
    cwd, env: { ...process.env, PORT: '0' }, stdio: 'inherit', windowsHide: true,
  })
  for (let i = 0; i < 100; i++) {
    try { if (state().pid === old.pid) break } catch {}
    await delay(50)
  }
  const first = state()
  assert.match(run('--check'), /Manual TVHub/)
  assert.deepEqual(state(), first)
  assert.match(run(), /new PID/)
  const second = state()
  assert.notEqual(second.pid, first.pid)
  assert.equal(second.port, first.port)
  // Only task control is simulated. Stop leaves the real listener running.
  const task = `
    $global:fixture = [pscustomobject]@{State='Running'; Actions=@([pscustomobject]@{
      WorkingDirectory=$PWD.Path; Arguments=('call "' + (Join-Path $PWD 'start.cmd') + '"')
    })}
    function Get-ScheduledTask { $global:fixture }
    function Stop-ScheduledTask { $global:fixture.State='Ready' }
    function Start-ScheduledTask {
      $env:PORT='${first.port}'
      Start-Process -FilePath (Join-Path $PWD 'start.cmd') -WindowStyle Hidden
    }
    & .\\packaging\\restart.ps1
  `
  const log = execute('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', task,
  ])
  assert.match(log, /scheduled task/)
  assert.match(log, /new PID/)
  const third = state()
  assert.notEqual(third.pid, second.pid)
  assert.equal(third.port, first.port)
  assert.equal((await (await fetch('http://127.0.0.1:' + third.port + '/api/status')).json()).pid, third.pid)
})
