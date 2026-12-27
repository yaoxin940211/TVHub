import { test } from 'node:test'
import assert from 'node:assert/strict'
import type Hls from 'hls.js'
import type {
  Fragment,
  FragmentLoaderContext as Context,
  LoaderCallbacks,
  LoaderConfiguration,
  LoaderStats,
} from 'hls.js'
import { bufferVod } from '../src/vod-buffer.ts'

function fixture() {
  const origin = 'http://localhost'
  const parts = Array.from(
    { length: 10 },
    (_, i) =>
      ({
        type: 'main',
        sn: 20 + i,
        level: 0,
        cc: 0,
        duration: 3,
        byteRange: [],
        url: origin + '/media/' + i + '.ts',
      }) as unknown as Fragment,
  )
  const calls: Fake[] = []
  class Fake {
    stats = { retry: 0, loaded: 0, total: 0 } as LoaderStats
    config!: LoaderConfiguration
    ctx!: Context
    cb!: LoaderCallbacks<Context>
    stopped = false
    load(ctx: Context, config: LoaderConfiguration, cb: LoaderCallbacks<Context>) {
      this.config = config
      this.ctx = ctx
      this.cb = cb
      calls.push(this)
    }
    progress(data: string) {
      this.cb.onProgress?.(this.stats, this.ctx, data, null)
    }
    destroy() {
      this.stopped = true
    }
    abort() {
      this.stopped = true
      this.cb.onAbort?.(this.stats, this.ctx, null)
    }
  }
  let stop = () => {}
  const engine = {
    config: { loader: Fake, progressive: true },
    levels: [{ details: { fragments: parts, live: false } }],
    on: (_event: string, fn: () => void) => {
      stop = fn
    },
  } as unknown as Hls
  const rate = bufferVod(engine, origin)
  const events: string[] = []
  const request = (i: number) => {
    const f = parts[i]
    const loader = new engine.config.fLoader!(engine.config)
    loader.load({ frag: f, url: f.url } as Context, { highWaterMark: 131072 } as LoaderConfiguration, {
      onProgress: (_stats, _ctx, data) => events.push(String(data)),
      onSuccess: () => events.push('done'),
      onError: () => events.push('error'),
      onTimeout: () => events.push('timeout'),
    })
    return loader
  }
  return { calls, events, request, parts, stop, rate, config: engine.config }
}
test('网页点播从明文切换到 AES-128 时整段交付，切回明文后恢复渐进加载和预读', () => {
  const { request, calls, parts } = fixture()
  Object.assign(parts[4], { cc: 1, encrypted: true, decryptdata: { method: 'AES-128' } })
  request(3)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].config.highWaterMark, 131072)
  request(4)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].config.highWaterMark, Number.MAX_SAFE_INTEGER)
  request(5)
  assert.equal(calls.length, 6)
  assert.equal(calls[2].config.highWaterMark, 131072)
})
test('切换倍速立即补充预读，完成一个补一个，降速和关闭时取消超量请求', () => {
  const { calls, request, rate, stop, config } = fixture()
  request(0)
  rate(1.5)
  assert.equal(calls.length, 6)
  assert.equal(config.maxBufferLength, 68)
  rate(2)
  assert.equal(config.maxBufferLength, 90)
  assert.equal(config.maxMaxBufferLength, 120)
  assert.equal(calls.length, 6)
  const first = calls[2]
  first.cb.onSuccess({ url: first.ctx.url }, first.stats, first.ctx, null)
  assert.deepEqual(
    calls.map((c) => c.ctx.frag.sn),
    [20, 21, 22, 23, 24, 25, 26],
  )
  rate(1)
  assert.equal(config.maxBufferLength, 45)
  assert.equal(config.maxMaxBufferLength, 75)
  assert(calls.slice(4).every((c) => c.stopped))
  stop()
  rate(2)
  assert.equal(calls.length, 7)
})
test('倍速时跳转立即取消旧分片，不越过分段边界，也不重复预读超大分片', () => {
  const { calls, request, rate, parts } = fixture()
  rate(2)
  request(0)
  calls[2].stats.total = 10 * 1024 * 1024
  calls[2].progress('large')
  assert(calls[2].stopped)
  parts[8].cc = 7
  request(6)
  assert(calls.slice(1, 6).every((c) => c.stopped))
  assert.deepEqual(
    calls.slice(6).map((c) => c.ctx.frag.sn),
    [26, 27],
  )
})
test('网页点播预读三个分片，按顺序交付缓存和后续数据，跳转及关闭释放旧请求', async () => {
  const { request, calls, events, stop } = fixture()
  request(0)
  assert.deepEqual(
    calls.map((c) => c.ctx.frag.sn),
    [20, 21, 22, 23],
  )
  calls[1].progress('early')
  assert.deepEqual(events, [])
  const active = request(1)
  await Promise.resolve()
  assert.equal(calls.length, 5)
  calls[1].progress('later')
  calls[1].cb.onSuccess({ url: calls[1].ctx.url }, calls[1].stats, calls[1].ctx, null)
  assert.deepEqual(events, ['early', 'later', 'done'])
  active.destroy()
  request(7)
  assert(calls.slice(1, 5).every((c) => c.stopped))
  stop()
  assert(calls.slice(6).every((c) => c.stopped))
})
test('预读失败后按需重取，跨时间线和非本机地址不预读', () => {
  const { request, calls, events, parts } = fixture()
  parts[2].cc = 1
  request(0)
  assert.equal(calls.length, 2)
  calls[1].cb.onTimeout(calls[1].stats, calls[1].ctx, null)
  request(1)
  assert.equal(calls[2].ctx.frag, parts[1])
  assert.deepEqual(events, [])
  parts[4].url = 'https://other.invalid/media/part.ts'
  request(3)
  assert.equal(calls.length, 4)
})
