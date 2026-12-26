import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import express from 'express'
import { Response } from 'undici'
import { installMedia } from '../src/media.ts'
import { VideoCache } from '../src/video-cache.ts'

const signal = new AbortController().signal
const url = 'https://example.org/movie.mp4'
async function temp(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'tvhub-cache-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

test('点播分片重启后复用，直播、密钥和清单始终联网', async (t) => {
  const dir = await temp(t)
  const counts = new Map<string, number>()
  async function serve() {
    const app = express()
    const cache = new VideoCache(dir)
    installMedia(
      app,
      () => 'https://example.org/live',
      () => 'https://example.org/movie',
      undefined,
      async (src) => {
        const name = new URL(src).pathname.slice(1)
        counts.set(name, (counts.get(name) || 0) + 1)
        const body = ['live', 'movie'].includes(name)
          ? '#EXTM3U\n#EXT-X-TARGETDURATION:8\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:8,\nvideo.ts\n#EXT-X-ENDLIST'
          : name
        return Object.defineProperty(new Response(body), 'url', { value: src })
      },
      cache,
    )
    const server = app.listen(0, '127.0.0.1')
    t.after(() => {
      server.close()
    })
    await once(server, 'listening')
    const addr = server.address()
    assert(addr && typeof addr !== 'string')
    const get = async (path: string) => (await fetch('http://127.0.0.1:' + addr.port + path)).text()
    for (const id of ['v1-0-0', '1']) {
      const list = await get('/media/' + id + '.m3u8')
      assert.equal(await get(list.match(/URI="([^"]+)"/)![1]), 'k')
      assert.equal(await get(list.split('\n').at(-2)!), 'video.ts')
    }
    assert.equal(cache.status().bytes, 8)
  }
  await serve()
  await serve()
  assert.deepEqual(Object.fromEntries(counts), { movie: 2, live: 2, k: 4, 'video.ts': 3 })
})

test('MP4 分段回放和拖动只补缺口，支持尾部请求', async (t) => {
  const cache = new VideoCache(await temp(t))
  const calls: string[] = []
  const body = '0123456789'
  const get = cache.wrap(async (_, __, range) => {
    calls.push(range!)
    const [, a, b] = range!.match(/^bytes=(\d+)-(\d+)$/)!
    return new Response(body.slice(+a, +b + 1), {
      status: 206,
      headers: { 'content-range': 'bytes ' + a + '-' + b + '/10' },
    })
  })
  assert.equal(await (await get(url, signal, 'bytes=3-5')).text(), '345')
  const full = await get(url, signal)
  assert.equal(full.status, 200)
  assert.equal(await full.text(), body)
  assert.equal(cache.status().bytes, 10)
  const suffix = await get(url, signal, 'bytes=-2')
  assert.equal(suffix.status, 206)
  assert.equal(suffix.headers.get('content-range'), 'bytes 8-9/10')
  assert.equal(await suffix.text(), '89')
  assert.equal(await (await get(url, signal, 'bytes=2-')).text(), '23456789')
  assert.deepEqual(calls, ['bytes=3-5', 'bytes=0-2', 'bytes=6-9'])
})

test('大文件按块存储，跨块读取，缓存文件丢失时自动联网恢复', async (t) => {
  const dir = await temp(t)
  const cache = new VideoCache(dir)
  const size = 4 * 1024 ** 2
  const data = Buffer.alloc(size + 42, 7)
  data.write('abcde', size - 2)
  let calls = 0
  const get = cache.wrap(async () => {
    calls++
    return new Response(data, { headers: { 'content-length': String(data.length) } })
  })
  await (await get(url, signal)).arrayBuffer()
  assert.equal(cache.status().bytes, data.length)
  const range = 'bytes=' + (size - 2) + '-' + (size + 2)
  assert.equal(await (await get(url, signal, range)).text(), 'abcde')
  assert.equal(calls, 1)
  const file = (await readdir(dir)).find((f) => f.includes('.0.'))!
  await rm(join(dir, file))
  assert.equal(await (await get(url, signal, range)).text(), 'abcde')
  assert.equal(calls, 2)
})

test('缓存上限持久化、按最近访问淘汰、清理范围和禁用', async (t) => {
  const dir = await temp(t)
  const cache = new VideoCache(dir)
  await cache.ready
  assert.deepEqual(cache.status(), { bytes: 0, limitGB: 50, warning: '' })
  for (const value of [-1, 0.5, '50', NaN, null, undefined]) await assert.rejects(cache.configure(value))
  await cache.configure(8)
  const calls: string[] = []
  const get = cache.wrap(async (name) => {
    calls.push(name)
    return new Response(name)
  })
  for (const name of ['one', 'two', 'one']) assert.equal(await (await get(name, signal)).text(), name)
  await cache['trim'](3)
  for (const name of ['one', 'two']) await (await get(name, signal)).text()
  assert.deepEqual(calls, ['one', 'two', 'two'])
  const restored = new VideoCache(dir)
  await restored.ready
  assert.equal(restored.status().limitGB, 8)
  assert.equal(restored.status().bytes, 6)
  const other = join(dir, 'keep.mp4')
  await writeFile(other, 'keep')
  await restored.configure(undefined, true)
  assert.equal(restored.status().bytes, 0)
  assert.equal(restored.status().limitGB, 8)
  assert.equal(await readFile(other, 'utf8'), 'keep')
  const request = restored.wrap(async () => new Response('abc'))
  await (await request(url, signal)).text()
  assert.equal(restored.status().bytes, 3)
  await restored.configure(0)
  await (await request(url, signal)).text()
  assert.equal(restored.status().bytes, 0)
})

test('清理期间未完成的旧请求不会回填，截断数据不会命中', async (t) => {
  const cache = new VideoCache(await temp(t))
  let finish!: () => void
  const wait = new Promise<void>((resolve) => {
    finish = resolve
  })
  const get = cache.wrap(async () => {
    await wait
    return new Response('hello')
  })
  await cache.ready
  const res = get(url, signal)
  await cache.configure(undefined, true)
  finish()
  assert.equal(await (await res).text(), 'hello')
  assert.equal(cache.status().bytes, 0)
  const truncated = cache.wrap(async () => new Response('abc', { headers: { 'content-length': '4' } }))
  await (await truncated(url, signal)).text()
  assert.equal(cache.status().bytes, 0)
})

test('同一地址的并发请求只占一份空间，源文件大小变化时丢弃旧分块', async (t) => {
  const cache = new VideoCache(await temp(t))
  let total = 8
  const get = cache.wrap(
    async (_, __, range) =>
      new Response('abcd', {
        status: 206,
        headers: { 'content-range': range!.replace('=', ' ') + '/' + total },
      }),
  )
  await Promise.all(
    Array.from({ length: 5 }, async () => {
      assert.equal(await (await get(url, signal, 'bytes=0-3')).text(), 'abcd')
    }),
  )
  assert.equal(cache.status().bytes, 4)
  total = 9
  await assert.rejects((await get(url, signal, 'bytes=4-7')).text())
  assert.equal(cache.status().bytes, 0)
})

test('缓存路径不可用时继续转发视频', async (t) => {
  const dir = await temp(t)
  const file = join(dir, 'file')
  await writeFile(file, 'keep')
  const cache = new VideoCache(file)
  const get = cache.wrap(async () => new Response('video'))
  assert.equal(await (await get(url, signal)).text(), 'video')
  assert.ok(cache.status().warning)
  assert.equal(cache.status().bytes, 0)
  assert.equal(await readFile(file, 'utf8'), 'keep')
})

test('固定和清单覆盖率跨重启保留，下载只复用同一地址和初始化上下文，清理会解除固定', async (t) => {
  const dir = await temp(t)
  const cache = new VideoCache(dir)
  await cache.ready
  const root = 'https://origin.invalid/series/index.m3u8?auth=private'
  const parts = [root + '/init.mp4', root + '/1.m4s', root + '/2.m4s']
  const get = cache.wrap(async () => new Response('fixture'))
  cache.remember(root, parts, parts[0])
  await (await get(parts[1], signal)).arrayBuffer()
  await (await get(url, signal)).arrayBuffer()
  await cache.pin(root, true)
  assert.equal(cache.coverage(root), 1 / 3)
  await cache['trim'](0)
  assert.equal(cache.status().bytes, 7)
  const restored = new VideoCache(dir)
  await restored.ready
  assert.equal(restored.isPinned(root), true)
  assert.equal(restored.coverage(root), 1 / 3)
  assert.equal((await restored.cached(parts[1], root, parts[0]))?.toString(), 'fixture')
  assert.equal(await restored.cached(parts[1], root, ''), undefined)
  assert.equal(await restored.cached(parts[1], root + '0', parts[0]), undefined)
  assert.equal(await restored.cached(parts[2], root, parts[0]), undefined)
  assert.ok(!(await readFile(join(dir, 'lists.json'), 'utf8')).includes('private'))
  await restored.configure(0)
  assert.equal(restored.metrics().pinned, 0)
  assert.equal(restored.coverage(root), 0)
  assert.equal(restored.status().bytes, 0)
})
test('MP4 下载跨重启校验相同大小但不同 ETag 的对象，补缺时整组失效', async (t) => {
  const dir = await temp(t)
  const cache = new VideoCache(dir)
  const get = cache.wrap(
    async () =>
      new Response('ABC', { status: 206, headers: { 'content-range': 'bytes 0-2/6', etag: '"version-1"' } }),
  )
  await (await get(url, signal, 'bytes=0-2')).arrayBuffer()
  const next = new VideoCache(dir)
  const range = { start: 0, size: 3, total: 6, validator: '"version-1"' }
  assert.equal((await next.cached(url, url, '', range))?.toString(), 'ABC')
  assert.equal(await next.cached(url, url, '', { ...range, validator: '"version-2"' }), undefined)
  assert.equal(await next.cached(url, url, '', { ...range, total: 10 }), undefined)
  assert.equal(await next.cached(url, url, '', { ...range, size: 4 }), undefined)
  assert.ok(!(await readdir(dir)).join('').includes('version-1'))
  const changed = next.wrap(
    async () =>
      new Response('xyz', { status: 206, headers: { 'content-range': 'bytes 3-5/6', etag: '"version-2"' } }),
  )
  const result = await changed(url, signal)
  await assert.rejects(result.text(), /已更新/)
  assert.equal(next.status().bytes, 0)
})
test('下载任务向播放提供已完成的分块，移除后不再读取临时文件', async (t) => {
  const dir = await temp(t)
  const cache = new VideoCache(dir)
  const file = join(dir, 'piece')
  await writeFile(file, 'abcdefgh')
  cache.publish('example', url, file, 8, 8, 20)
  let remote = 0
  const get = cache.wrap(async () => {
    remote++
    return new Response('original')
  })
  const r = await get(url, signal, 'bytes=10-18')
  assert.equal(r.status, 206)
  assert.equal(r.headers.get('content-range'), 'bytes 10-15/20')
  assert.equal(await r.text(), 'cdefgh')
  assert.equal(remote, 0)
  cache.unpublish('example')
  assert.equal(await (await get(url, signal, 'bytes=10-18')).text(), 'original')
  assert.equal(remote, 1)
})
