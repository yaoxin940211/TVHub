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
  now += 16 * 60000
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
  assert.equal(entries[1].mode, 'direct')
  assert(!/https?:|merge-|fingerprint|queue|\/media\/|"path"/i.test(JSON.stringify(entries)))
  await assert.rejects(other.cancel(entries[0].token))
  assert(!stopped)
  await client.cancel(entries[0].token)
  assert(stopped)
  assert.equal((await fetch(url + '/' + entries[0].token)).status, 404)
})

test('手机多集请求逐项检查片库、来源和数量，拒绝时不留下部分任务', async (t) => {
  let now = 1
  const { url, mp4, post } = await setup(t, { now: () => now })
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
  now += 16 * 60000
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

test('手机临时名额用完时等候，移除或过期后补位，跨设备共用的视频保留到最后', async (t) => {
  let now = 1,
    starts = 0
  const { url, hls, db, mp4 } = await setup(t, {
    now: () => now,
    prepare: async (_url, _work, file) => {
      starts++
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
  const list = await client.list()
  assert.equal(starts, 4)
  assert(list[4].waitingForSpace)
  assert.equal(list[0].minutesLeft, 15)
  await client.cancel(jobs[0].token)
  assert.equal(starts, 4)
  assert.equal(await (await fetch(url + '/' + shared.token + '/file')).text(), 'mock')
  await other.cancel(shared.token)
  assert.equal(starts, 5)
  now += 10 * 60000
  const waiting = await client.list()
  assert.equal(waiting[0].minutesLeft, 5)
  assert.equal(waiting[3].state, 'ready')
  now += 6 * 60000
  const resumed = await client.list()
  assert.equal(resumed.length, 10)
  assert.equal(resumed[0].token, jobs[5].token)
  assert.equal(resumed[0].state, 'preparing')
  assert.equal(starts, 8 + 1)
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
  now += 16 * 60_000
  assert.equal((await fetch(path)).status, 404)
  for (let n = 0; n < 50 && readdirSync(directory).length; n++) await wait(10)
  assert.deepEqual(readdirSync(directory), [])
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
