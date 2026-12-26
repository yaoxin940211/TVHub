import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomInt } from 'node:crypto'
import { createServer } from 'node:net'
import { mkdtempSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { output, tag } from '../packaging/version.mjs'

const portable = process.argv.includes('--portable')
const archive = join(output, 'TVHub-' + tag + (portable ? '-Windows-x64-Lite.zip' : '-Server.tar.gz'))
const work = mkdtempSync(join(tmpdir(), 'tvhub-smoke-'))
const cwd = join(work, 'TVHub')
async function run() {
  const probe = createServer()
  for (let attempt = 0; ; attempt++) {
    probe.listen(randomInt(49152, 65536), '127.0.0.1')
    try {
      await once(probe, 'listening')
      break
    } catch (err) {
      if (attempt >= 15 || !['EADDRINUSE', 'EACCES'].includes(err.code)) throw err
    }
  }
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const child = spawn(portable ? join(cwd, 'runtime/node.exe') : process.execPath, ['runtime/server.cjs'], {
    cwd,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      ...process.env,
      PORT: String(port),
      TVHUB_OFFLINE: '1',
      TVHUB_LOCAL_ONLY: '1',
      TVHUB_DOWNLOAD_DIRS: '',
      TVHUB_PUBLIC_HOST: '',
    },
  })
  const done = once(child, 'exit')
  const request = (route, options = {}) =>
    fetch('http://127.0.0.1:' + port + route, { signal: AbortSignal.timeout(8000), ...options })
  try {
    let status
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw Error('测试进程提前退出')
      status = await request('/api/status').catch(() => null)
      if (status?.ok) break
      await wait(120)
    }
    assert(status?.ok)
    assert.deepEqual(await status.json(), {
      service: 'TVHub',
      api: 2,
      local: true,
      version: tag,
      upgrading: false,
    })
    for (const route of ['/', '/vod', '/admin', '/api/channels', '/api/downloads', '/api/vod']) {
      const r = await request(route)
      assert.equal(r.status, 200, route)
      if (route.startsWith('/api/')) await r.json()
      else assert.match(await r.text(), /id="app"/)
    }
    assert.equal((await request('/api/admin')).status, 401)
    const password = readFileSync(join(cwd, 'data/initial-admin.txt'), 'utf8').split('\n')[1].split(' ')[1]
    const login = await request('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-TVHub': '1' },
      body: JSON.stringify({ username: 'admin', password }),
    })
    assert.equal(login.status, 200)
    const overview = await request('/api/admin', {
      headers: { cookie: login.headers.get('set-cookie').split(';')[0] },
    })
    const data = await overview.json()
    assert.equal(data.updates.portable, portable)
    assert.equal(data.updates.automatic, false)
    assert.equal(data.port, port)
    return data.sources.length
  } finally {
    if (child.exitCode === null) child.kill()
    await done
  }
}
try {
  execFileSync(process.platform === 'win32' ? 'tar.exe' : 'tar', ['-xf', archive, '-C', work])
  const initial = await run()
  assert(initial > 0)
  assert.equal(await run(), initial)
  console.log('验证通过', archive, '两次启动、页面、片库工作线程和管理员登录')
} finally {
  await rm(work, { recursive: true, force: true, maxRetries: 5 })
}
