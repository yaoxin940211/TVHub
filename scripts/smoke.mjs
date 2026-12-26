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
import { unixTarget } from '../packaging/unix.mjs'
import { extract } from 'tar'
import { extractWindowsZip } from '../packaging/archive.mjs'

const portable = process.argv.includes('--portable')
const unix = portable && process.platform !== 'win32' ? unixTarget() : null
const edition = unix ? unix.edition + '.tar.gz' : portable ? 'Windows-x64-Lite.zip' : 'Server.tar.gz'
const archive = join(output, 'TVHub-' + tag + '-' + edition)
const work = mkdtempSync(join(tmpdir(), 'tvhub-smoke-'))
const cwd = join(work, 'TVHub')
function remux() {
  const tool = (name, args, input) =>
    execFileSync(join(cwd, 'runtime', name), args, {
      input,
      timeout: 20000,
      env: { ...process.env, PATH: '' },
    })
  const input = tool('ffmpeg', [
    '-v',
    'error',
    '-nostdin',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=128x72:rate=10',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440',
    '-t',
    '2',
    '-c:v',
    'mpeg2video',
    '-threads',
    '1',
    '-c:a',
    'aac',
    '-f',
    'mpegts',
    'pipe:1',
  ])
  const output = join(work, 'merged.mp4')
  tool(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-protocol_whitelist',
      'pipe',
      '-f',
      'mpegts',
      '-i',
      'pipe:0',
      '-map',
      '0:v:0',
      '-map',
      '0:a?',
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      output,
    ],
    input,
  )
  const { streams, format } = JSON.parse(
    tool('ffprobe', [
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      '-f',
      'mov',
      '-count_frames',
      '-show_entries',
      'format=duration:stream=codec_name,height,nb_read_frames',
      '-of',
      'json',
      output,
    ]),
  )
  assert.equal(streams[0].height, 72)
  assert.equal(Number(streams[0].nb_read_frames), 20)
  assert.equal(streams[1].codec_name, 'aac')
  assert(Math.abs(Number(format.duration) - 2) < 0.2)
}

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
  const command = unix
    ? join(cwd, unix.launcher)
    : portable
      ? join(cwd, 'runtime/node.exe')
      : process.execPath
  const child = spawn(command, unix ? [] : ['runtime/server.cjs'], {
    cwd: unix ? work : cwd,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      ...process.env,
      ...(unix ? { PATH: '' } : {}),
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
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const overview = await request('/api/admin', { headers: { cookie } })
    if (portable) {
      const response = await request('/api/admin/diagnose', {
        method: 'POST',
        headers: { cookie, 'X-TVHub': '1', 'Content-Type': 'application/json' },
        body: '{}',
      })
      assert.equal(response.status, 200)
      const checks = await response.json()
      for (const name of ['分片合并', '视频校验']) assert(checks.find((c) => c.name === name)?.ok, name)
    }
    const data = await overview.json()
    assert.equal(data.updates.portable, portable && !unix)
    assert.equal(data.updates.automatic, false)
    assert.equal(data.port, port)
    return data.sources.length
  } finally {
    if (child.exitCode === null) child.kill()
    await done
  }
}
try {
  if (archive.endsWith('.zip')) extractWindowsZip(archive, work)
  else await extract({ cwd: work, file: archive, strict: true })
  const logo = readFileSync(join(cwd, 'dist/assets/东方卫视.png'))
  assert.equal(logo.readUInt32BE(0), 0x89504e47, '中文台标必须完整解压')
  if (unix) remux()
  const initial = await run()
  assert(initial > 0)
  assert.equal(await run(), initial)
  console.log('验证通过', archive, '两次启动、页面、片库工作线程和管理员登录')
} finally {
  await rm(work, { recursive: true, force: true, maxRetries: 5 })
}
