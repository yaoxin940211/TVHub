import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import express from 'express'
import { Agent, Response, fetch as remote } from 'undici'
import { DatabaseSync } from 'node:sqlite'
import { listenOnLoopback } from './helpers/listen.ts'
import { openEgress, withMedia } from '../src/egress.ts'
import { singleExit, createMediaRetry, RemoteHttpError } from '../src/media-retry.ts'
import { installMedia } from '../src/media.ts'
import { shareMedia } from '../src/shared-fetch.ts'
import type { ServerResponse } from 'node:http'
import type { ExitPage } from '../src/shared/egress.ts'

test('不同影片引用同一 HLS 分片时按发起影片计量，复用连接不串片，历史重启保留并按期清理', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tvhub-egress-'))
  const path = join(dir, 'egress.db')
  const app = express()
  const db = openEgress(app, path)
  // 与 network.ts 一样使用项目的连接池。Node 22 的全局连接池不发布响应体分块事件。
  const dispatcher = new Agent()
  t.after(() => dispatcher.close())
  const body = '#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nshared.ts?secret=test\n#EXT-X-ENDLIST'
  const upstream = await listenOnLoopback((req, res) => res.end(req.url?.includes('shared') ? 'hello' : body))
  const addr = upstream.address()
  assert(addr && typeof addr !== 'string')
  installMedia(
    app,
    () => undefined,
    (key) => ({
      url: 'https://film.test/' + key + '.m3u8',
      name: key === 'v1-0-0' ? '春日' : '冬夜',
      line: '云端 https://private.test/key',
    }),
    undefined,
    singleExit((url, signal) =>
      remote('http://127.0.0.1:' + addr.port + new URL(url).pathname, { signal, dispatcher }).then((r) =>
        Object.defineProperty(r, 'url', { value: url }),
      ),
    ),
  )
  const server = await listenOnLoopback(app)
  const address = server.address()
  assert(address && typeof address !== 'string')
  const base = 'http://127.0.0.1:' + address.port
  let closed = false
  t.after(() => {
    server.close()
    upstream.close()
    if (!closed) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const parts = await Promise.all(
    [1, 2].map(
      async (id) => (await (await fetch(base + '/media/v' + id + '-0-0.m3u8')).text()).split('\n')[3],
    ),
  )
  assert.notEqual(parts[0], parts[1])
  for (const i of [0, 1, 0]) assert.equal(await (await fetch(base + parts[i])).text(), 'hello')
  const data: ExitPage = await (await fetch(base + '/api/admin/egress')).json()
  assert.equal(data.total, 2)
  assert.equal(data.rows.find((r) => r.name === '春日')?.bytes, Buffer.byteLength(body) + 10)
  assert.equal(data.rows.find((r) => r.name === '冬夜')?.requests, 2)
  assert.equal(data.traffic.default, Buffer.byteLength(body) * 2 + 15)
  assert.doesNotMatch(JSON.stringify(data), /private|secret|film\.test/)
  db.close()
  closed = true
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 86400000 })
  const history = express()
  const reopened = openEgress(history, path)
  const api = await listenOnLoopback(history)
  try {
    const a = api.address()
    assert(a && typeof a !== 'string')
    const load = async (params: string): Promise<ExitPage> =>
      (await fetch('http://127.0.0.1:' + a.port + '/api/admin/egress?' + params)).json()
    assert.equal((await load('')).total, 0)
    assert.equal((await load('period=1')).total, 0)
    assert.equal((await load('period=7&kind=点播&route=default&q=春日')).total, 1)
    assert.equal((await load('period=30&route=fallback')).total, 0)
    t.mock.timers.tick(31 * 86400000)
    assert.equal((await load('period=30')).total, 0)
    const stored = new DatabaseSync(path, { readOnly: true })
    try {
      assert.equal(stored.prepare('SELECT count(*) AS n FROM egress').get()?.n, 0)
    } finally {
      stored.close()
    }
  } finally {
    api.close()
    reopened.close()
  }
})
test('合并请求只计一次回源，传输过程中可查实时流量，单个观众退出不影响计量', async (t) => {
  let response: ServerResponse | undefined
  const source = await listenOnLoopback((_req, res) => {
    response = res
    res.write('hello')
  })
  const app = express()
  const recorder = openEgress(app, ':memory:')
  const api = await listenOnLoopback(app)
  t.after(() => {
    source.closeAllConnections()
    source.close()
    api.close()
    recorder.close()
  })
  const server = source.address(),
    address = api.address()
  assert(server && typeof server !== 'string' && address && typeof address !== 'string')
  const dispatcher = new Agent()
  t.after(() => dispatcher.close())
  const get = shareMedia(singleExit((url, signal) => remote(url, { signal, dispatcher })))
  const load = async (): Promise<ExitPage> =>
    (await fetch('http://127.0.0.1:' + address.port + '/api/admin/egress')).json()
  const read = () =>
    withMedia({ kind: '点播', name: '并发测试', line: '高清' }, () =>
      get('http://127.0.0.1:' + server.port, new AbortController().signal),
    )
  const [a, b] = await Promise.all([read(), read()])
  await a.body!.cancel()
  const interim = await load()
  assert.equal(interim.traffic.default, 5)
  assert.equal(interim.requests.default, 1)
  response!.end(' world')
  assert.equal(await b.text(), 'hello world')
  assert.equal((await load()).traffic.default, 11)
})

test('切换记录可区分备用重试和切回首选，支持筛选和分页', async (t) => {
  const app = express()
  const recorder = openEgress(app, ':memory:')
  const server = await listenOnLoopback(app)
  t.after(() => {
    server.close()
    recorder.close()
  })
  const addr = server.address()
  assert(addr && typeof addr !== 'string')
  const load = async (params: string): Promise<ExitPage> =>
    (await fetch('http://127.0.0.1:' + addr.port + '/api/admin/egress?' + params)).json()
  const signal = new AbortController().signal
  const url = 'https://test.example/video.mp4'
  let first = false
  const get = createMediaRetry()(
    async () => {
      if (!first) throw new RemoteHttpError(451)
      return new Response('ok')
    },
    async () => {
      if (first) throw new RemoteHttpError(503)
      return new Response('ok')
    },
  )
  const run = (i: number) =>
    withMedia({ kind: '点播', name: '电影' + i, line: '测试' }, () => get(url, signal))
  await run(0)
  first = true
  for (let i = 1; i <= 30; i++) await run(i)
  const switches = await load('switched=1')
  assert.equal(switches.total, 2)
  assert.equal(switches.rows.find((r) => r.route === 'primary')?.reason, '切换至首选 · HTTP 503')
  assert.equal((await load('route=primary&page=2')).rows.length, 6)
  assert.equal((await load('kind=测速')).total, 0)
  assert.equal((await load('q=%25')).total, 0)
})
