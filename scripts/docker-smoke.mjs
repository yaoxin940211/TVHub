import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import { randomUUID, createHash } from 'node:crypto'

// Executed inside the newly created, offline smoke container with throwaway volumes.
// Its saved MP4 must remain downloadable after the container is replaced.
function seedSavedVideo() {
  if (process.env.TVHUB_OFFLINE !== '1' || process.cwd() !== '/opt/tvhub') throw Error('测试环境不匹配')
  const { DatabaseSync } = require('node:sqlite')
  const { randomUUID, createHash } = require('node:crypto')
  const { execFileSync } = require('node:child_process')
  const { readFileSync } = require('node:fs')
  const db = new DatabaseSync('data/tvhub.db')
  const queue = new DatabaseSync('downloads/.queue.db')
  const id = randomUUID(),
    film = '01'.repeat(12)
  const url = 'https://media.tvhub.test/already-saved.m3u8'
  const source = db
    .prepare(
      "INSERT INTO sources(title,kind,address) VALUES('Offline','vod','https://media.tvhub.test/catalog')",
    )
    .run().lastInsertRowid
  const routes = [{ code: 'demo', episodes: [{ key: 'main', label: 'Full', url }] }]
  const row = db
    .prepare(
      "INSERT INTO vod(source,remote,film,name,category,year,remark,routes) VALUES(?,'demo',?,'Demo','Movie','2026','',?)",
    )
    .run(source, film, JSON.stringify(routes)).lastInsertRowid
  const path = '/media/v' + row + '-0-0.m3u8'
  const file = 'Demo [' + id.slice(0, 8) + '].mp4'
  execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=128x72:rate=10',
    '-t',
    '2',
    '-c:v',
    'libx264',
    '-threads',
    '1',
    'downloads/' + file,
  ])
  const fingerprint = createHash('sha256').update(url).digest('hex')
  const job = {
    id,
    film,
    path,
    fingerprint,
    file,
    source,
    state: 'done',
    name: 'Demo',
    episode: 'main',
    root: '/opt/tvhub/downloads',
  }
  queue.prepare('INSERT INTO jobs(id,data) VALUES(?,?)').run(id, JSON.stringify(job))
  db.close()
  queue.close()
  const hash = createHash('sha256')
    .update(readFileSync('downloads/' + file))
    .digest('hex')
  console.log(JSON.stringify({ film, path, id, hash }))
}

const image = process.argv[2] || 'tvhub:test'
const docker = (...args) =>
  execFileSync('docker', args, { encoding: 'utf8', timeout: 60000, windowsHide: true }).trim()
const prefix = 'tvhub-test-' + randomUUID()
const volumes = []
let container, fixture
try {
  for (const name of ['data', 'downloads']) {
    const volume = prefix + '-' + name
    assert.equal(docker('volume', 'create', volume), volume)
    volumes.push(volume)
  }
  for (let i = 0; i < 2; i++) {
    container = docker(
      'run',
      '--detach',
      '--init',
      '--publish',
      '127.0.0.1::3000',
      '--env',
      'TVHUB_OFFLINE=1',
      '--volume',
      volumes[0] + ':/opt/tvhub/data',
      '--volume',
      volumes[1] + ':/opt/tvhub/downloads',
      image,
    )
    assert.match(container, /^[a-f0-9]{64}$/)
    const url = 'http://' + docker('port', container, '3000/tcp')
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/)
    const request = (path) => fetch(url + path, { signal: AbortSignal.timeout(4000) })
    let status
    for (let n = 0; n < 60; n++) {
      status = await request('/api/status').catch(() => null)
      if (status?.ok) break
      await wait(200)
    }
    if (!status?.ok) throw Error('启动失败 ' + (status?.status || '') + ' ' + docker('logs', container))
    const fields = await status.json()
    assert.equal(fields.service, 'TVHub')
    assert.equal(fields.local, false)
    assert.equal((await request('/api/downloads')).status, 403)
    assert.equal((await request('/api/admin')).status, 401)
    assert.equal((await request('/api/vod')).status, 200)
    assert.equal((await request('/')).status, 200)
    assert.notEqual(docker('exec', container, 'id', '-u'), '0')
    for (const tool of ['ffprobe', 'ffmpeg']) docker('exec', container, tool, '-version')
    for (const dir of ['data', 'downloads']) {
      const run = i
        ? "require('fs').readFileSync('" + dir + "/probe','utf8') === 'ok' || process.exit(1)"
        : "require('fs').writeFileSync('" + dir + "/probe','ok')"
      docker('exec', container, 'node', '-e', run)
    }
    if (!i)
      fixture = JSON.parse(
        docker(
          'exec',
          container,
          'node',
          '--input-type=commonjs',
          '-e',
          '(' + seedSavedVideo.toString() + ')()',
        ),
      )
    else {
      const post = (path, body) =>
        fetch(url + path, {
          method: 'POST',
          signal: AbortSignal.timeout(8000),
          headers: { 'Content-Type': 'application/json', 'X-TVHub': '1', Origin: url },
          body: JSON.stringify(body),
        })
      for (const action of ['remove', 'settings', 'limit']) {
        assert.equal((await post('/api/downloads', { action, id: fixture.id, deleteFile: true })).status, 403)
      }
      assert.equal((await request('/api/downloads/' + fixture.id + '/file')).status, 403)
      const info = await post('/api/phone-downloads', { film: fixture.film, path: fixture.path })
      assert.equal(info.status, 200)
      const ticket = await info.json()
      assert.equal(ticket.mode, 'saved')
      assert(!JSON.stringify(ticket).includes(fixture.id))
      const file = await request('/api/phone-downloads/' + ticket.token + '/file')
      assert.equal(file.status, 200)
      assert.match(file.headers.get('content-disposition'), /^attachment;/)
      assert.equal(
        createHash('sha256')
          .update(Buffer.from(await file.arrayBuffer()))
          .digest('hex'),
        fixture.hash,
      )
    }
    docker('rm', '-f', container)
    container = undefined
  }
  console.log(
    'Docker 验证通过，非特权运行、端口映射、权限、FFmpeg、重新创建容器、双卷持久化与手机下载复用校验',
  )
} finally {
  if (container && /^[a-f0-9]{64}$/.test(container)) docker('rm', '-f', container)
  for (const volume of volumes) docker('volume', 'rm', volume)
}
