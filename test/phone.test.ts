import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { listenOnLoopback } from './helpers/listen.ts'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { writeFileSync, readdirSync } from 'node:fs'
import express from 'express'
import { Response } from 'undici'
import { installDownloads } from '../src/downloads.ts'
import { installPhoneDownloads } from '../src/phone-downloads.ts'
import { phoneRetentionHours } from '../src/phone-retention.ts'
import { createPhoneClient } from '../src/phone-client.ts'
import { openDatabase } from '../src/database.ts'
import { downloadOptions } from '../src/download-catalog.ts'
import { temporaryDirectory } from './helpers/workspace.ts'
import { seedLibrary } from './helpers/seed.ts'

async function setup(
  t: TestContext,
  options: Parameters<typeof installPhoneDownloads>[3] = {},
  existing = false,
) {
  // Close SQLite before the temporary directory hook on Windows.
  t.after(() => {
    server.close()
    server.closeAllConnections()
    close()
    store.close()
    db.close()
  })
  const root = temporaryDirectory(t)
  const app = express()
  const db = openDatabase(':memory:', { defaults: false })
  await seedLibrary(db)
  const file = join(root, 'existing.mp4')
  if (existing) writeFileSync(file, 'saved-video')
  // Exercise the routes with exactly the LAN permissions applied by the main app.
  app.use((_req, res, next) => {
    res.locals.local = false
    next()
  })
  const store = installDownloads(app, db, join(root, 'queue'))
  const directory = join(root, 'temp')
  const close = installPhoneDownloads(app, db, existing ? () => file : store.completedFile, {
    ...options,
    directory,
  })
  const server = await listenOnLoopback(app)
  const address = server.address()
  assert(address && typeof address !== 'string')
  const base = 'http://127.0.0.1:' + address.port + '/api/'
  const url = base + 'phone-downloads'
  const post = (body: unknown, path = url) =>
    fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-TVHub': '1' },
      body: JSON.stringify(body),
    })
  const select = (name: string) => {
    const film = String(db.prepare('SELECT film FROM vod WHERE name=?').get(name)?.film)
    const path = [...downloadOptions(db, film).keys()][0]
    return { film, path }
  }
  return { base, url, post, mp4: select('星海列车'), hls: select('远山与河流'), db, directory }
}

test('局域网只能按片库分集保存，不能访问本机队列或提交任意路径', async (t) => {
  const { base, url, post, mp4 } = await setup(t)
  for (const path of ['downloads', 'downloads/abc/file', 'downloads/abc/play'])
    assert.equal((await fetch(base + path)).status, 403)
  for (const action of ['settings', 'remove', 'pause', 'scan', 'follow'])
    assert.equal((await post({ action, id: 'all' }, base + 'downloads')).status, 403)
  assert.equal((await fetch(url, { method: 'POST' })).status, 403)
  assert.equal(
    (await fetch(url, { method: 'POST', headers: { 'X-TVHub': '1', Origin: 'https://example.org' } })).status,
    403,
  )
  assert.equal((await fetch(url)).status, 404)
  assert.equal((await fetch(url + '/unknown/file')).status, 404)
  for (const path of [
    '../../data/tvhub.db',
    'https://example.org/file.mp4',
    '/api/downloads/job/file',
    '/media/1.m3u8',
  ])
    assert.equal((await post({ ...mp4, path })).status, 400)
  assert.equal((await post({ ...mp4, film: '0'.repeat(24) })).status, 404)
  assert.equal((await post({ ...mp4, action: 'remove' })).status, 400)
  assert.equal((await post({ ...mp4, path: 'x'.repeat(4096) })).status, 413)
  const invalid = await fetch(url, {
    method: 'POST',
    headers: { 'X-TVHub': '1', 'Content-Type': 'application/json' },
    body: '{',
  })
  assert.equal(invalid.status, 400)
  assert.deepEqual(await invalid.json(), { error: '请检查下载请求' })
})

test('MP4 按需流式转发并支持续传，未传输前不访问上游，令牌会过期', async (t) => {
  let requests = 0
  let now = 1
  const { url, post, mp4 } = await setup(t, {
    now: () => now,
    get: async (_url, _signal, range) => {
      requests++
      assert.equal(range, 'bytes=4-7')
      return new Response('ftyp', {
        status: 206,
        headers: {
          'content-type': 'video/mp4',
          'content-range': 'bytes 4-7/24',
          'content-length': '4',
          'accept-ranges': 'bytes',
        },
      })
    },
  })
  const info = await (await post(mp4)).json()
  assert.equal(info.mode, 'direct')
  assert.equal(requests, 0)
  assert(!JSON.stringify(info).includes('https://'))
  const r = await fetch(url + '/' + info.token + '/file', { headers: { Range: 'bytes=4-7' } })
  assert.equal(r.status, 206)
  assert.equal(r.headers.get('Content-Range'), 'bytes 4-7/24')
  assert.equal(
    r.headers.get('content-disposition'),
    "attachment; filename*=UTF-8''" + encodeURIComponent(info.name),
  )
  assert.equal(await r.text(), 'ftyp')
  assert.equal(requests, 1)
  now += 48 * hour
  assert.equal((await fetch(url + '/' + info.token + '/file')).status, 404)
})

test('已下载清单复用成片，不再请求上游，来源停用后不可继续下载', async (t) => {
  const { url, post, hls, db } = await setup(
    t,
    { get: async () => assert.fail('已有文件不应再请求分片') },
    true,
  )
  const info = await (await post(hls)).json()
  assert.equal(info.mode, 'saved')
  const path = url + '/' + info.token + '/file'
  assert.equal(await (await fetch(path)).text(), 'saved-video')
  db.exec('UPDATE sources SET enabled=0')
  assert.equal((await fetch(path)).status, 410)
  assert.equal((await post(hls)).status, 404)
})

test('加密或直播清单不可下载，失败后不会留下成片', async (t) => {
  let body = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF:3,\na.ts\n#EXT-X-ENDLIST'
  const { url, post, hls, directory } = await setup(t, { get: async () => new Response(body) })
  for (const hint of [/加密/, /结束/]) {
    const { token } = await (await post(hls)).json()
    let failed = false
    for (let n = 0; n < 50; n++) {
      const data = await (await fetch(url + '/' + token)).json()
      if (data.state === 'failed') {
        assert.match(data.error, hint)
        failed = true
        break
      }
      await wait(10)
    }
    assert(failed)
    assert.equal((await fetch(url + '/' + token + '/file')).status, 409)
    body = '#EXTM3U\n#EXTINF:3,\na.ts'
  }
  for (let n = 0; n < 50 && readdirSync(directory).length; n++) await wait(10)
  assert.deepEqual(readdirSync(directory), [])
})

const device = 'a'.repeat(32)
const hour = 60 * 60_000

test('服务重启恢复未过期成片，保留原期限、校验片库并重新签发凭据', async (t) => {
  const cleanup: Array<() => void> = []
  t.after(() => {
    for (const stop of cleanup) stop()
  })
  const root = temporaryDirectory(t)
  const directory = join(root, 'temp')
  const database = join(root, 'test.db')
  let now = 1,
    starts = 0
  async function start() {
    const db = openDatabase(database, { defaults: false })
    if (!starts) await seedLibrary(db)
    const app = express()
    const close = installPhoneDownloads(app, db, () => undefined, {
      directory,
      now: () => now,
      prepare: async (_url, _work, file) => {
        starts++
        writeFileSync(file, 'mock-ready')
        return 10
      },
    })
    const server = await listenOnLoopback(app)
    const address = server.address()
    assert(address && typeof address !== 'string')
    const url = 'http://127.0.0.1:' + address.port + '/api/phone-downloads'
    const stop = () => {
      if (!db.isOpen) return
      server.close()
      server.closeAllConnections()
      close()
      db.close()
    }
    cleanup.push(stop)
    const local = close.playback({ savedPaths: () => new Map(), playbackFile: () => undefined })
    return { db, url, client: createPhoneClient(url, device), stop, local }
  }
  const first = await start()
  assert.equal(phoneRetentionHours(first.db), 48)
  first.db.prepare('INSERT INTO phone_settings(id,hours) VALUES(1,?)').run(72)
  const film = String(first.db.prepare("SELECT film FROM vod WHERE name='远山与河流'").get()!.film)
  const paths = series(first.db, film, 3)
  await first.client.add(film, paths)
  const before = await first.client.list()
  const firstPath = first.local.savedPaths(film).get(paths[0])
  assert.ok(firstPath)
  assert.equal(before[0].minutesLeft, 72 * 60)
  const rows = JSON.stringify(first.db.prepare('SELECT * FROM phone_ready').all())
  assert(!rows.includes(device) && !rows.includes(before[0].token) && !rows.includes('https://'))
  first.db.exec('UPDATE phone_settings SET hours=1')
  first.stop()
  now += 50 * hour
  const second = await start()
  assert.equal(phoneRetentionHours(second.db), 1)
  const after = await second.client.list()
  const restored = second.local.savedPaths(film)
  assert.equal(restored.size, 3)
  assert.notEqual(restored.get(paths[0]), firstPath)
  assert.equal(after.length, 3)
  assert.equal(after[0].minutesLeft, 22 * 60)
  assert.notEqual(after[0].token, before[0].token)
  assert.equal((await fetch(second.url + '/' + before[0].token + '/file')).status, 404)
  assert.equal(await (await fetch(second.url + '/' + after[0].token + '/file')).text(), 'mock-ready')
  assert.deepEqual(await createPhoneClient(second.url, 'b'.repeat(32)).list(), [])
  await second.client.cancel(after[0].token)
  assert.equal(second.local.savedPaths(film).size, 2)
  second.stop()
  const third = await start()
  assert.equal((await third.client.list()).length, 2)
  third.db.exec('UPDATE sources SET enabled=0')
  third.stop()
  const last = await start()
  assert.deepEqual(await last.client.list(), [])
  assert.equal(starts, 3)
  for (let i = 0; i < 50 && readdirSync(directory).length; i++) await wait(10)
  assert.deepEqual(readdirSync(directory), [])
})

test('关掉手机过夜后仍从合并就绪时算足 48 小时，查看和保存不延长期限', async (t) => {
  let now = 1
  let complete!: (bytes: number) => void
  const ready = new Promise<number>((resolve) => {
    complete = resolve
  })
  const { url, hls, mp4 } = await setup(t, {
    now: () => now,
    prepare: async (source, _work, file) => {
      writeFileSync(file, 'video')
      return source.endsWith('.mp4') ? 5 : ready
    },
  })
  const client = createPhoneClient(url, device)
  const [job] = await client.add(hls.film, [hls.path])
  await client.add(mp4.film, [mp4.path])
  now += hour
  assert.equal((await client.list())[0].state, 'preparing')
  complete(5)
  const file = url + '/' + job.token + '/file'
  assert.equal((await client.list())[0].minutesLeft, 48 * 60)
  now += 47 * hour
  assert.equal((await client.list()).length, 1)
  assert.equal(await (await fetch(file)).text(), 'video')
  now += hour - 1
  assert.equal((await client.list())[0].minutesLeft, 1)
  now++
  assert.equal((await fetch(file)).status, 404)
})

test('手机下载中心按浏览器隔离，重开保留进度，多次提交同一分集只占一个位置', async (t) => {
  let stopped = false
  const { url, hls, mp4 } = await setup(t, {
    prepare: async (_url, _work, _file, signal, report) => {
      report({ done: 263, total: 1703, bytes: 215600000, merging: false }, 215600000)
      try {
        await wait(30000, null, { signal })
      } finally {
        stopped = signal.aborted
      }
      return 0
    },
  })
  const client = createPhoneClient(url, device)
  const [first, reopened] = await Promise.all([
    client.add(hls.film, [hls.path]),
    client.add(hls.film, [hls.path]),
  ])
  assert.equal(first[0].token, reopened[0].token)
  await client.add(mp4.film, [mp4.path])
  const other = createPhoneClient(url, 'b'.repeat(32))
  assert.deepEqual(await other.list(), [])
  assert.equal((await fetch(url + '/center')).status, 403)
  const entries = await createPhoneClient(url, device).list()
  assert.equal(entries.length, 2)
  assert.equal(entries[0].done, 263)
  assert.equal(entries[1].mode, 'mp4')
  assert(!/https?:|merge-|fingerprint|queue|\/media\/|"path"/i.test(JSON.stringify(entries)))
  await assert.rejects(other.cancel(entries[0].token))
  assert(!stopped)
  await client.cancel(entries[0].token)
  assert(stopped)
  assert.equal((await fetch(url + '/' + entries[0].token)).status, 404)
})

test('手机多集请求逐项检查片库、来源和数量，拒绝时不留下部分任务', async (t) => {
  let now = 1
  const { url, mp4, post } = await setup(t, { now: () => now }, true)
  const client = createPhoneClient(url, device)
  const body = { film: mp4.film, paths: [mp4.path] }
  assert.equal((await post(body, url + '/batch')).status, 403)
  for (const headers of [
    { 'X-TVHub': '0', Origin: '' },
    { 'X-TVHub': '1', Origin: 'http://example.org' },
  ]) {
    const r = await fetch(url + '/batch', {
      method: 'POST',
      headers: { ...headers, 'X-TVHub-Phone': device, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(r.status, 403)
  }
  for (const paths of [
    [mp4.path, 'https://example.org/a.mp4'],
    [mp4.path, '/media/v999-0-0.mp4'],
    Array(17).fill(mp4.path),
  ]) {
    await assert.rejects(client.add(mp4.film, paths))
  }
  assert.deepEqual(await client.list(), [])
  const [first] = await client.add(mp4.film, [mp4.path, mp4.path])
  assert.equal((await client.list()).length, 1)
  now += 48 * hour
  assert.deepEqual(await client.list(), [])
  assert.notEqual((await client.add(mp4.film, [mp4.path]))[0].token, first.token)
})

function series(db: ReturnType<typeof openDatabase>, film: string, count: number) {
  const episodes = Array.from({ length: count }, (_, i) => ({
    label: '第' + (i + 1) + '集',
    url: 'https://media.tvhub.test/' + i + '.m3u8',
  }))
  db.prepare('UPDATE vod SET routes=? WHERE film=?').run(JSON.stringify([{ code: '主线', episodes }]), film)
  return [...downloadOptions(db, film).keys()]
}

test('手机关闭网页后服务器独立完成整批视频，成片不占准备名额，最后一个用户移除才释放', async (t) => {
  let now = 1,
    starts = 0
  let begin!: () => void
  const gate = new Promise<void>((resolve) => {
    begin = resolve
  })
  const { url, hls, db, mp4 } = await setup(t, {
    now: () => now,
    prepare: async (_url, _work, file) => {
      starts++
      await gate
      writeFileSync(file, 'mock')
      return 4
    },
  })
  const paths = series(db, hls.film, 16)
  const client = createPhoneClient(url, device)
  const other = createPhoneClient(url, 'b'.repeat(32))
  const [shared] = await other.add(hls.film, [paths[0]])
  const jobs = await client.add(hls.film, paths.slice(0, 15))
  await assert.rejects(client.add(mp4.film, [mp4.path]), /16 集/)
  assert.equal(starts, 2)
  assert.equal(jobs[14].state, 'queued')
  // 不再访问任何接口，模拟手机退出网页。
  now += hour
  begin()
  for (let i = 0; i < 100 && starts < 15; i++) await wait(10)
  assert.equal(starts, 15)
  now += 10 * hour
  const list = await client.list()
  assert.equal(list.length, 15)
  assert(list.every((j) => j.state === 'ready' && j.minutesLeft === 38 * 60))
  await client.cancel(jobs[0].token)
  assert.equal(await (await fetch(url + '/' + shared.token + '/file')).text(), 'mock')
  await other.cancel(shared.token)
  now += 38 * hour
  assert.deepEqual(await client.list(), [])
})

test('服务器磁盘空间不足先排队，空间恢复后继续准备', async (t) => {
  let free = false,
    starts = 0
  const { url, hls } = await setup(t, {
    hasSpace: () => free,
    prepare: async (_url, _work, file) => {
      starts++
      writeFileSync(file, 'mock')
      return 4
    },
  })
  const client = createPhoneClient(url, device)
  const [job] = await client.add(hls.film, [hls.path])
  assert.equal(job.state, 'queued')
  assert(job.waitingForSpace)
  assert.equal(starts, 0)
  free = true
  await client.list()
  assert.equal((await client.list())[0].state, 'ready')
  assert.equal(starts, 1)
})

test('手机后台按顺序准备两集，取消、失败、完成后自动补位，轮到时复核来源', async (t) => {
  const starts: string[] = []
  const finish: Array<(success: boolean) => void> = []
  let active = 0,
    peak = 0
  const { url, hls, db } = await setup(t, {
    prepare: async (source, _work, _file, signal) => {
      starts.push(new URL(source).pathname)
      peak = Math.max(++active, peak)
      try {
        const ok = await new Promise<boolean>((resolve) => {
          finish.push(resolve)
          signal.addEventListener('abort', () => resolve(false), { once: true })
        })
        if (!ok) throw Error('失败')
        return 10
      } finally {
        active--
      }
    },
  })
  const client = createPhoneClient(url, device)
  const paths = series(db, hls.film, 7)
  const jobs = await client.add(hls.film, paths)
  assert.deepEqual(
    jobs.map((j) => j.state),
    ['preparing', 'preparing', ...Array(5).fill('queued')],
  )
  assert.equal((await fetch(url + '/' + jobs[2].token + '/file')).status, 409)
  await client.cancel(jobs[2].token)
  await client.cancel(jobs[0].token)
  async function started(n: number) {
    for (let i = 0; i < 50 && starts.length < n; i++) await wait(10)
    assert.equal(starts.length, n)
  }
  await started(3)
  finish[1](false)
  await started(4)
  finish[2](true)
  await started(5)
  db.exec('UPDATE sources SET enabled=0')
  finish[3](true)
  finish[4](true)
  const entries = await client.list()
  assert.deepEqual(
    entries.map((j) => j.state),
    ['failed', 'ready', 'ready', 'ready', 'failed'],
  )
  assert.deepEqual(starts, ['/0.m3u8', '/1.m3u8', '/3.m3u8', '/4.m3u8', '/5.m3u8'])
  assert.equal(peak, 2)
})

test('同一清单只合并一次，取消最后一台设备后才中断并清理临时文件', async (t) => {
  let starts = 0
  let cancelled = false
  const { url, post, hls, directory } = await setup(t, {
    prepare: async (_url, _work, _file, signal) => {
      starts++
      try {
        await wait(30000, null, { signal })
      } finally {
        cancelled = signal.aborted
      }
      return 0
    },
  })
  const a = await (await post(hls)).json()
  const b = await (await post(hls)).json()
  assert.notEqual(a.token, b.token)
  assert.equal(starts, 1)
  assert.equal((await post({}, url + '/' + a.token + '/cancel')).status, 204)
  assert(!cancelled)
  assert.equal((await fetch(url + '/' + b.token)).status, 200)
  assert.equal((await post({}, url + '/' + b.token + '/cancel')).status, 204)
  for (let n = 0; n < 50 && readdirSync(directory).length; n++) await wait(10)
  assert(cancelled)
  assert.deepEqual(readdirSync(directory), [])
})
test('MP4 拒绝伪装的页面、空文件、错误续传区间和多段请求', async (t) => {
  let count = 0
  const { url, post, mp4 } = await setup(t, {
    get: async () => {
      count++
      if (count === 1)
        return new Response('<html>broken</html>', { headers: { 'content-type': 'video/mp4' } })
      if (count === 2) return new Response(Buffer.alloc(0))
      return new Response(Buffer.from('test'), { status: 206, headers: { 'content-range': 'bytes 0-3/15' } })
    },
  })
  const info = await (await post(mp4)).json()
  const file = url + '/' + info.token + '/file'
  for (const range of ['', '', 'bytes=4-7', 'bytes=1-3,5-7']) {
    const r = await fetch(file, { headers: range ? { Range: range } : {} })
    assert.equal(r.status, range.includes(',') ? 416 : 502)
    assert.equal(r.headers.get('content-disposition'), null)
  }
  assert.equal(count, 3)
})
test('合并完成后允许续传，链接过期自动清理，临时凭据不泄露目录', async (t) => {
  let now = 1
  const { url, post, hls, directory } = await setup(t, {
    now: () => now,
    prepare: async (_url, _work, file) => {
      writeFileSync(file, 'mock-ready')
      return 10
    },
  })
  const { token } = await (await post(hls)).json()
  const path = url + '/' + token
  const data = await (await fetch(path)).json()
  assert.equal(data.state, 'ready')
  assert.equal(data.bytes, 10)
  assert(!JSON.stringify(data).includes('merge-'))
  const response = await fetch(path + '/file', { headers: { Range: 'bytes=5-9' } })
  assert.equal(response.status, 206)
  assert.equal(await response.text(), 'ready')
  now += 48 * hour
  assert.equal((await fetch(path)).status, 404)
  for (let n = 0; n < 50 && readdirSync(directory).length; n++) await wait(10)
  assert.deepEqual(readdirSync(directory), [])
})

test('传输跨过到期时间仍可完成，传完才释放记录', async (t) => {
  let now = 1
  let finish!: () => void
  const { url, mp4, post } = await setup(t, {
    now: () => now,
    get: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Buffer.from('0000ftypdemo'))
            finish = () => {
              controller.enqueue(Buffer.from('end'))
              controller.close()
            }
          },
        }),
        { headers: { 'content-type': 'video/mp4' } },
      ),
  })
  const { token } = await (await post(mp4)).json()
  const path = url + '/' + token
  const transfer = await fetch(path + '/file')
  now += 49 * hour
  assert.equal((await post({}, path + '/cancel')).status, 409)
  finish()
  assert.equal(await transfer.text(), '0000ftypdemoend')
  assert.equal((await fetch(path)).status, 404)
})

test('手机中途断开 MP4 传输会立即取消上游流', async (t) => {
  let stopped = false
  const { url, post, mp4 } = await setup(t, {
    get: async (_url, signal) => {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Buffer.from('0000ftypdemo'))
            signal.addEventListener(
              'abort',
              () => {
                stopped = true
                controller.error(signal.reason)
              },
              { once: true },
            )
          },
        }),
      )
    },
  })
  const ticket = await (await post(mp4)).json()
  const r = await fetch(url + '/' + ticket.token + '/file', { signal: AbortSignal.timeout(6000) })
  assert.equal(r.status, 200)
  await r.body!.cancel()
  for (let n = 0; n < 100 && !stopped; n++) await wait(10)
  assert(stopped)
})
