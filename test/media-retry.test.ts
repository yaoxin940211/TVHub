import assert from 'node:assert/strict'
import net from 'node:net'
import { randomInt } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Response } from 'undici'
import express from 'express'
import { openEgress, withMedia } from '../src/egress.ts'
import type { ExitPage } from '../src/shared/egress.ts'
import { directFirst, createMediaRetry, RemoteHttpError, type RemoteGet } from '../src/media-retry.ts'
import { listenOnLoopback } from './helpers/listen.ts'

const url = 'http://media.test/index.m3u8'
const signal = new AbortController().signal

test('播放和下载按不同源端口重试完整跳转，保留 Range，订阅和非法跳转不重试', async (t) => {
  const first = randomInt(35000, 45000)
  const split = first + 512
  const end = split + 511
  const seen: string[] = []
  const server = await listenOnLoopback((req, res) => {
    const port = req.socket.remotePort!
    const route = port >= split && port <= end ? '备用' : port >= first && port < split ? '首选' : '普通'
    seen.push([route, req.url, req.headers.range].join(' '))
    if (req.url === '/live.m3u8')
      return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nhttp://cdn.test/sub.m3u8')
    if (req.url === '/sub.m3u8') return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nvideo.ts')
    if (req.url === '/index.m3u8') res.writeHead(302, { location: 'http://cdn.test/video.ts' })
    else if (req.url === '/invalid') res.writeHead(302, { location: 'http://127.0.0.1/private' })
    else if (req.url === '/subscription' || route !== '备用') res.writeHead(403)
    else res.writeHead(206, { 'content-range': 'bytes 1-2/10' })
    res.end('ok')
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  // 仅替换本测试进程的 TCP 目标，保留真实的源端口绑定、HTTP 连接池和 URL 校验。
  const connect = net.connect
  t.mock.method(net, 'connect', (options: net.TcpNetConnectOpts) => {
    assert.match(options.host!, /^(media|cdn)\.test$/)
    return connect({ ...options, host: '127.0.0.1', port: address.port })
  })
  const env = process.env
  process.env = {
    ...env,
    TVHUB_MEDIA_PORT_RANGES: [first + '-' + (split - 1), split + '-' + end].join(','),
    TVHUB_OUTBOUND_PORT_RANGE: '',
    TVHUB_OFFLINE: '0',
  }
  t.after(() => {
    process.env = env
  })
  const { openMedia, openRemote, remotePool } = await import('../src/network.ts')
  const range = 'bytes=1-2'
  const app = express()
  const recorder = openEgress(app, ':memory:')
  t.after(recorder.close)
  const movie = { kind: '点播' as const, name: '山海 · 第1集', line: '高清' }
  const r = await withMedia(movie, () => openMedia(url, signal, range))
  assert.equal(r.url, 'http://cdn.test/video.ts')
  assert.equal(r.status, 206)
  assert.equal(await r.text(), 'ok')
  assert.equal(
    await (await withMedia({ ...movie, kind: '电脑下载' }, () => remotePool(2)(r.url, signal, range))).text(),
    'ok',
  )
  assert.deepEqual(seen.splice(0), [
    '首选 /index.m3u8 bytes=1-2',
    '首选 /video.ts bytes=1-2',
    '备用 /index.m3u8 bytes=1-2',
    '备用 /video.ts bytes=1-2',
    '备用 /video.ts bytes=1-2',
  ])
  // 普通媒体池已记住备用出口。国内检测在跳转后也只用直连，点播仍先直连。
  const { probe } = await import('../src/media.ts')
  await assert.rejects(probe(url, true), /HTTP 403/)
  assert.deepEqual(seen.splice(0), ['首选 /index.m3u8 ', '首选 /video.ts '])
  await assert.rejects(probe('http://media.test/live.m3u8', true), /HTTP 403/)
  assert.deepEqual(seen.splice(0), ['首选 /live.m3u8 ', '首选 /sub.m3u8 ', '首选 /video.ts '])
  const vod = remotePool(2, 'vod')
  for (let i = 0; i < 2; i++) {
    assert.equal(await (await vod(r.url, signal, range)).text(), 'ok')
    assert.deepEqual(seen.splice(0), ['首选 /video.ts bytes=1-2', '备用 /video.ts bytes=1-2'])
  }
  await assert.rejects(vod('http://media.test/invalid', signal), /仅支持公网来源/)
  assert.deepEqual(seen.splice(0), ['首选 /invalid '])
  await assert.rejects(openMedia('http://media.test/invalid', signal), /仅支持公网来源/)
  await assert.rejects(openRemote('http://media.test/subscription', signal), /HTTP 403/)
  assert.equal(seen.length, 2)
  assert.equal(seen[0], '备用 /invalid ')
  assert.match(seen[1], / \/subscription $/)
  process.env.TVHUB_OFFLINE = '1'
  await assert.rejects(openMedia(url, signal), /离线模式/)
  assert.equal(seen.length, 2)
  t.mock.restoreAll()
  const api = await listenOnLoopback(app)
  t.after(() => {
    api.close()
  })
  const addr = api.address()
  assert(addr && typeof addr !== 'string')
  const data: ExitPage = await (await fetch('http://127.0.0.1:' + addr.port + '/api/admin/egress')).json()
  assert.equal(data.total, 3)
  assert.equal(data.traffic.fallback, 6)
  assert.equal(data.traffic.primary, 4)
  const switched = data.rows.find((r) => r.route === 'fallback' && r.kind === '点播')!
  assert.equal(switched.name, movie.name)
  assert.equal(switched.reason, '切换至备用 · HTTP 403')
  assert.equal(switched.bytes, 4)
  assert.ok(switched.port >= split && switched.port <= end)
  assert.equal(data.rows.find((r) => r.kind === '电脑下载')?.reason, '沿用备用 · HTTP 403')
  assert.equal(data.rows.find((r) => r.route === 'primary')?.error, 'HTTP 403')
  assert.doesNotMatch(JSON.stringify(data), /media\.test|cdn\.test/)
})

test('国内线路检测遇到超时、拒绝或拦截页只走直连，不读写播放的备用偏好', async () => {
  const retry = createMediaRetry(25)
  const calls: string[] = []
  const primary: RemoteGet = async (url, signal) => {
    calls.push('直连')
    if (url.endsWith('slow')) await delay(2000, undefined, { signal })
    if (url.endsWith('html')) return new Response('拒绝', { headers: { 'Content-Type': 'text/html' } })
    if (url.endsWith('ok')) return new Response('ok')
    throw new RemoteHttpError(403)
  }
  const fallback = async () => {
    calls.push('代理')
    return new Response('ok')
  }
  const normal = retry(primary, fallback)
  const domestic = retry(primary, fallback, true)
  await normal(url, signal)
  assert.deepEqual(calls.splice(0), ['直连', '代理'])
  await assert.rejects(domestic(url + '/slow', signal), { name: 'AbortError' })
  await assert.rejects(domestic(url, signal), /HTTP 403/)
  await assert.rejects(domestic(url + '/html', signal), /返回网页/)
  await domestic(url + '/ok', signal)
  await normal(url, signal)
  assert.deepEqual(calls, ['直连', '直连', '直连', '直连', '代理'])
})

test('备用出口可切回首选，站点偏好按来源隔离且五分钟到期', async () => {
  let now = 0
  const calls: string[] = []
  let direct = false
  const get = createMediaRetry(3500, () => now)(
    async () => {
      calls.push('首选')
      if (!direct) throw new RemoteHttpError(451)
      return new Response('ok')
    },
    async () => {
      calls.push('备用')
      if (direct) throw new RemoteHttpError(502)
      return new Response('ok')
    },
  )
  await get(url, signal)
  await get('http://other.test/test.ts', signal)
  assert.deepEqual(calls.splice(0), ['首选', '备用', '首选', '备用'])
  now += 300001
  await get(url, signal)
  direct = true
  await get(url, signal)
  await get(url, signal)
  assert.deepEqual(calls, ['首选', '备用', '备用', '首选', '首选'])
})

test('首选出口等待响应头超时才切换，已开始传输和手动取消均不再重试', async () => {
  const retry = createMediaRetry(25)
  let count = 0
  const second = async () => {
    count++
    return new Response('ok')
  }
  const wait: RemoteGet = async (_, input) => {
    await delay(2000, undefined, { signal: input })
    return new Response('late')
  }
  let active: AbortSignal | undefined
  await retry(async (_, input) => {
    active = input
    return new Response('ok')
  }, second)(url, signal)
  const cancel = new AbortController()
  const pending = retry(wait, second)(url, cancel.signal)
  cancel.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(count, 0)
  assert.equal(await (await retry(wait, second)(url, signal)).text(), 'ok')
  assert.equal(active?.aborted, false)
  assert.equal(count, 1)
})

test('网络错误或拦截页只重试一次，普通客户端错误和 TLS 证书错误不重试', async () => {
  for (const status of [400, 401, 404, 416, 429, 503, 408, 'ECONNRESET', 'CERT_HAS_EXPIRED', 'html']) {
    let calls = 0
    const get = createMediaRetry()(
      async () => {
        if (status === 'html') return new Response('<html>', { headers: { 'Content-Type': 'text/html' } })
        if (typeof status === 'number') throw new RemoteHttpError(status)
        throw Error('fetch failed', { cause: { code: status } })
      },
      async () => {
        calls++
        throw new RemoteHttpError(503)
      },
    )
    await assert.rejects(get(url, signal))
    assert.equal(calls, [503, 408, 'ECONNRESET', 'html'].includes(status) ? 1 : 0)
  }
})

test('点播遇到慢直连时保留请求，代理失败不影响直连，下一次仍先直连', async () => {
  const seen: string[] = []
  let release!: () => void
  const ready = new Promise<void>((resolve) => {
    release = resolve
  })
  const get = directFirst(
    async (_, input, range) => {
      seen.push('直连 ' + range)
      await ready
      input.throwIfAborted()
      return new Response('直连')
    },
    async (_, __, range) => {
      seen.push('备用 ' + range)
      release()
      throw new RemoteHttpError(502)
    },
    10,
  )
  assert.equal(await (await get(url, signal, 'bytes=1-2')).text(), '直连')
  await get(url, signal)
  assert.deepEqual(seen, ['直连 bytes=1-2', '备用 bytes=1-2', '直连 undefined'])
})

test('点播代理胜出只取消未完成的直连，恢复后不沿用代理', async () => {
  const inputs: AbortSignal[] = []
  const get = directFirst(
    async (_, input) => {
      inputs.push(input)
      if (inputs.length === 1) await delay(1000, undefined, { signal: input })
      return new Response('直连')
    },
    async (_, input) => {
      inputs.push(input)
      return new Response('代理')
    },
    10,
  )
  assert.equal(await (await get(url, signal)).text(), '代理')
  assert.deepEqual(
    inputs.map((i) => i.aborted),
    [true, false],
  )
  assert.equal(await (await get(url, signal)).text(), '直连')
})

test('点播只为可重试错误或拦截页启用备用，取消后不再尝试', async () => {
  let calls = 0
  const backup = async () => {
    calls++
    return new Response('备用')
  }
  for (const status of [403, 404, 416, 503, 'html', '证书']) {
    const get = directFirst(async () => {
      if (status === 'html') return new Response('错误', { headers: { 'content-type': 'text/html' } })
      if (typeof status === 'string') throw Error('证书校验失败')
      throw new RemoteHttpError(status)
    }, backup)
    if ([403, 503, 'html'].includes(status)) assert.equal(await (await get(url, signal)).text(), '备用')
    else await assert.rejects(get(url, signal))
  }
  const cancel = new AbortController()
  const pending = directFirst(
    async (_, input) => {
      await delay(1000, undefined, { signal: input })
      return new Response()
    },
    backup,
    10,
  )(url, cancel.signal)
  cancel.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await delay(25)
  assert.equal(calls, 3)
})

test('双出口并行时退出会同时取消两条请求', async () => {
  const controller = new AbortController()
  const pending: AbortSignal[] = []
  const wait: RemoteGet = async (_, input) => {
    pending.push(input)
    if (pending.length === 2) controller.abort()
    await delay(1000, undefined, { signal: input })
    return new Response()
  }
  await assert.rejects(directFirst(wait, wait, 10)(url, controller.signal), { name: 'AbortError' })
  assert.deepEqual(
    pending.map((s) => s.aborted),
    [true, true],
  )
})
