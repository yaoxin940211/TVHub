import { rm } from 'node:fs/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { listenOnLoopback } from './helpers/listen.ts'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import express from 'express'
import { Response } from 'undici'
import { downloadMedia, parseDownloadList, type FetchMedia } from '../src/download-media.ts'
import { installDownloads } from '../src/downloads.ts'
import { VideoCache } from '../src/video-cache.ts'
import { ffmpeg } from '../src/ffmpeg.ts'

const base = 'https://example.org/video/index.m3u8'
function temp(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'tvhub-dl-'))
  t.after(() => rm(dir, { force: true, recursive: true, maxRetries: 8, retryDelay: 125 }))
  return dir
}

test('默认下载解析仅处理完整明文清单，优先高码率，拒绝内网和加密分片', () => {
  const body = '#EXTM3U\n#EXTINF:4,\n1.ts\n#EXT-X-ENDLIST'
  assert.deepEqual(parseDownloadList(body, base), {
    format: 'mpegts',
    pieces: [{ url: 'https://example.org/video/1.ts' }],
  })
  assert.equal(
    parseDownloadList(
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=200\nlo.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=900\nhi.m3u8',
      base,
    ),
    'https://example.org/video/hi.m3u8',
  )
  assert.throws(() => parseDownloadList(body.replace('1.ts', 'http://127.0.0.1/test.ts'), base), /公网/)
  assert.throws(
    () => parseDownloadList(body.replace('#EXTINF', '#EXT-X-KEY:METHOD=AES-128\n#EXTINF'), base),
    /加密/,
  )
  assert.throws(() => parseDownloadList(body.replace('#EXT-X-ENDLIST', ''), base), /已结束/)
})
test('MP4 在断点后只请求缺失的块，按原顺序写出', async (t) => {
  const dir = temp(t),
    output = join(dir, 'test.mp4'),
    work = join(dir, 'work')
  const chunk = 4 * 1024 ** 2
  const data = Buffer.alloc(chunk + 128, 3)
  data.write('ftyp', 4)
  data.fill(1, chunk)
  let first = 0
  const get: FetchMedia = async (_url, signal, range) => {
    const [, from, to] = range!.match(/bytes=(\d+)-(\d+)/)!
    if (+from === 0 && +to > 0) first++
    if (+from) await wait(150, null, { signal })
    return new Response(data.subarray(+from, +to + 1), {
      status: 206,
      headers: { 'content-range': 'bytes ' + from + '-' + to + '/' + data.length },
    })
  }
  const c = new AbortController(),
    url = 'https://example.org/test.mp4'
  await assert.rejects(
    downloadMedia(
      url,
      work,
      output,
      c.signal,
      (p) => {
        if (p.done === 1) c.abort()
      },
      get,
    ),
    /abort/i,
  )
  await downloadMedia(url, work, output, new AbortController().signal, () => {}, get)
  assert.equal(first, 1)
  assert.deepEqual(readFileSync(output), data)
})
function playlist(names: string[]) {
  return ['#EXTM3U', ...names.map((name) => '#EXTINF:1,\n' + name), '#EXT-X-ENDLIST'].join('\n')
}
test('兼容旧版断点，清单插入和换签后只复用地址相同的分片，缓存不计入网速', async (t) => {
  const dir = temp(t),
    work = join(dir, 'work')
  let body = playlist(['a.ts', 'b.ts?v=1', 'c.ts'])
  const plan = parseDownloadList(body, base)
  const legacy = join(work, createHash('sha256').update(JSON.stringify(plan)).digest('hex'))
  mkdirSync(legacy, { recursive: true })
  for (let i = 0; i < 3; i++) writeFileSync(join(legacy, String(i)), 'old')
  const calls: string[] = []
  const get: FetchMedia = async (url) => {
    if (url === base) return new Response(body)
    calls.push(url.split('/').pop()!)
    return new Response('new')
  }
  async function collect() {
    const c = new AbortController()
    let network = -1
    await assert.rejects(
      downloadMedia(
        base,
        work,
        join(dir, 'out.mp4'),
        c.signal,
        (p, received) => {
          if (p.done === p.total) {
            network = received
            c.abort()
          }
        },
        get,
      ),
      /abort/i,
    )
    return network
  }
  assert.equal(await collect(), 0)
  assert.deepEqual(calls, [])
  body = playlist(['insert.ts', 'a.ts', 'b.ts?v=2', 'c.ts', 'c.ts'])
  assert.equal(await collect(), 9)
  assert.deepEqual(calls.sort(), ['b.ts?v=2', 'c.ts', 'insert.ts'])
})

test('并发分片遇到限流后退避减半，重试完成后逐步恢复', async (t) => {
  const dir = temp(t),
    c = new AbortController()
  const configured = Number(process.env.TVHUB_DOWNLOAD_THREADS)
  const limit = Number.isInteger(configured) && configured >= 1 && configured <= 32 ? configured : 24
  const body = playlist(Array.from({ length: limit * 4 }, (_, i) => i + '.ts'))
  let first = 0,
    active = 0,
    peak = 0,
    failures = 0,
    attempts = 0
  const recovery: number[] = []
  const get: FetchMedia = async (url, signal) => {
    if (url === base) return new Response(body)
    const initial = attempts++ < limit
    if (!initial) recovery.push(++active)
    else peak = Math.max(peak, ++active)
    await wait(30, undefined, { signal })
    active--
    if (initial && url.endsWith('/0.ts')) {
      first = Date.now()
      failures++
      throw Error('HTTP 429')
    }
    if (!initial) assert.ok(Date.now() - first >= 3900)
    return new Response('piece')
  }
  await assert.rejects(
    downloadMedia(
      base,
      join(dir, 'work'),
      join(dir, 'out.mp4'),
      c.signal,
      (p) => {
        if (p.done === p.total) c.abort()
      },
      get,
    ),
    /abort/i,
  )
  assert.equal(failures, 1)
  assert.equal(peak, limit)
  assert.equal(attempts, limit * 4 + 1)
  const reduced = Math.max(1, Math.floor(limit / 2))
  assert.equal(Math.max(...recovery.slice(0, reduced + 1)), reduced)
  if (limit > 1) assert.ok(Math.max(...recovery) > reduced)
})

function makeTsPlaylist(dir: string, seconds: number) {
  execFileSync(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=96x64:rate=10',
      '-t',
      String(seconds),
      '-c:v',
      'libx264',
      '-g',
      '10',
      '-sc_threshold',
      '0',
      '-f',
      'hls',
      '-hls_list_size',
      '0',
      '-hls_time',
      '1',
      'index.m3u8',
    ],
    { cwd: dir, windowsHide: true },
  )
}

test('真实 FFmpeg 合并分片，恢复任务时复用已下载的分片', async (t) => {
  if (ffmpeg === 'ffmpeg' && spawnSync(ffmpeg, ['-version'], { windowsHide: true }).status !== 0) {
    t.skip('系统缺少 FFmpeg')
    return
  }
  const dir = temp(t),
    output = join(dir, '片目.mp4'),
    work = join(dir, 'work')
  makeTsPlaylist(dir, 8)
  const calls = new Map<string, number>()
  const get: FetchMedia = async (url, signal) => {
    const file = url.split('/').pop()!
    if (file.endsWith('.ts')) {
      calls.set(file, (calls.get(file) || 0) + 1)
      if (file !== 'index0.ts') await wait(120, null, { signal })
    }
    return new Response(readFileSync(join(dir, file)))
  }
  const c = new AbortController()
  await assert.rejects(
    downloadMedia(
      base,
      work,
      output,
      c.signal,
      (p) => {
        if (p.done === 1) c.abort()
      },
      get,
    ),
    /abort/i,
  )
  let checked = false
  await downloadMedia(base, work, output, new AbortController().signal, () => {}, get, {
    id: 'merge',
    verify: true,
    verified(v) {
      checked = true
      assert.equal(v.height, 64)
      assert.equal(v.audio, false)
      assert.equal(v.codec, 'h264')
      assert.ok(Math.abs(v.duration - 8) < 0.1)
    },
  })
  assert.ok(checked)
  assert.equal(calls.get('index0.ts'), 1)
  assert.equal(calls.size, 8)
  const result = execFileSync(
    ffmpeg,
    ['-v', 'error', '-i', output, '-f', 'null', '-', '-progress', 'pipe:1'],
    { encoding: 'utf8', windowsHide: true },
  )
  assert.match(result, /frame=80\b/)
})
test('电脑下载混合明文和 AES-128 的 TS，按序号和显式 IV 轮换，断点后能合并成片', async (t) => {
  if (ffmpeg === 'ffmpeg' && spawnSync(ffmpeg, ['-version'], { windowsHide: true }).status !== 0) {
    t.skip('系统缺少 FFmpeg')
    return
  }
  const dir = temp(t)
  const work = join(dir, 'work')
  const output = join(dir, 'mixed.mp4')
  makeTsPlaylist(dir, 5)
  const body = [
    '#EXTM3U',
    '#EXT-X-MEDIA-SEQUENCE:42',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:1,',
    'index0.ts',
    '#EXT-X-KEY:METHOD=AES-128,URI="a.key",KEYFORMAT="identity"',
    '#EXTINF:1,',
    'index1.ts',
    '#EXTINF:1,',
    'index2.ts',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:1,',
    'index3.ts',
    '#EXT-X-KEY:METHOD=AES-128,URI="b.key",IV=0x1234',
    '#EXTINF:1,',
    'index4.ts',
    '#EXT-X-ENDLIST',
  ].join('\n')
  const keys = [randomBytes(16), randomBytes(16)]
  const calls: string[] = []
  const c = new AbortController()
  const get: FetchMedia = async (url, signal) => {
    const name = url.split('/').at(-1)!
    calls.push(name)
    if (url === base) return new Response(body)
    if (name.endsWith('.key')) return new Response(keys[name === 'a.key' ? 0 : 1])
    const i = Number(name[5])
    const bytes = readFileSync(join(dir, name))
    if (i === 0 || i === 3) return new Response(bytes)
    if (i === 4 && !c.signal.aborted) await wait(5000, null, { signal })
    const iv = Buffer.alloc(16)
    iv.writeUInt32BE(i === 4 ? 0x1234 : 42 + i, 12)
    const cipher = createCipheriv('aes-128-cbc', keys[i === 4 ? 1 : 0], iv)
    return new Response(Buffer.concat([cipher.update(bytes), cipher.final()]))
  }
  const cache = new VideoCache(join(dir, 'cache'))
  await cache.ready
  cache.cached = async () => assert.fail('加密清单不能复用播放缓存')
  cache.publish = () => assert.fail('不能把已解密分片提供给在线播放')
  const options = { id: 'mixed', verify: true, allowIdentity: true, cache }
  await assert.rejects(
    downloadMedia(
      base,
      work,
      output,
      c.signal,
      (p) => {
        if (p.done === 4) c.abort()
      },
      get,
      options,
    ),
    /abort/i,
  )
  assert.equal(calls.filter((n) => n === 'a.key').length, 1)
  await downloadMedia(base, work, output, new AbortController().signal, () => {}, get, options)
  assert.equal(calls.filter((n) => n === 'index1.ts').length, 1)
  const frames = execFileSync(
    ffmpeg,
    ['-v', 'error', '-i', output, '-f', 'null', '-', '-progress', 'pipe:1'],
    { encoding: 'utf8', windowsHide: true },
  )
  assert.match(frames, /frame=50\b/)
})

test('电脑下载拒绝 DRM、内网密钥和无效序号，不请求密钥或分片', async (t) => {
  const dir = temp(t)
  for (const tag of [
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"',
    '#EXT-X-SESSION-KEY:METHOD=AES-128,URI="key"',
    '#EXT-X-KEY:METHOD=AES-128,URI="key",IV=bad',
    '#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXT-X-BYTERANGE:16@0',
    '#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXT-X-MAP:URI="init.mp4"',
    '#EXT-X-KEY:METHOD=AES-128,URI="key",KEYFORMAT="com.apple.streamingkeydelivery"',
    '#EXT-X-KEY:METHOD=AES-128,URI="http://127.0.0.1/key"',
    '#EXT-X-MEDIA-SEQUENCE:18446744073709551616\n#EXT-X-KEY:METHOD=AES-128,URI="key"',
  ]) {
    const calls: string[] = []
    await assert.rejects(
      downloadMedia(
        base,
        join(dir, 'work'),
        join(dir, 'out.mp4'),
        new AbortController().signal,
        () => {},
        async (url) => {
          calls.push(url)
          return new Response('#EXTM3U\n' + tag + '\n#EXTINF:1,\npart.ts\n#EXT-X-ENDLIST')
        },
        { id: 'reject', allowIdentity: true },
      ),
      /加密|公网|序号/,
    )
    assert.deepEqual(calls, [base])
  }
})

test('MP4 坏块校验失败后重新请求，普通中断仍可复用已写完的块', async (t) => {
  const dir = temp(t)
  const url = 'https://example.org/v.mp4'
  const header = Buffer.from('0000ftypisom')
  const invalid = Buffer.alloc(header.length)
  let transfers = 0
  const get: FetchMedia = async (_url, _signal, range) => {
    const probe = range === 'bytes=0-0'
    if (!probe) transfers++
    const b = probe ? header.subarray(0, 1) : transfers === 1 ? invalid : header
    return new Response(b, {
      status: 206,
      headers: { etag: '"same"', 'content-range': 'bytes 0-' + (b.length - 1) + '/' + header.length },
    })
  }
  const file = join(dir, 'out.mp4')
  const run = () => downloadMedia(url, join(dir, 'work'), file, new AbortController().signal, () => {}, get)
  await assert.rejects(run(), /无效的 MP4/)
  await run()
  assert.equal(transfers, 2)
  assert.deepEqual(readFileSync(file), header)
})
test('下载队列仅限本机，按片库选集去重，并发上限、暂停、重启恢复和移除记录', async (t) => {
  const dir = temp(t)
  const db = new DatabaseSync(':memory:')
  db.exec(
    'CREATE TABLE sources(id INTEGER,title TEXT,enabled INTEGER); INSERT INTO sources VALUES(1,1,1); CREATE TABLE vod(id INTEGER,film TEXT,name TEXT,routes TEXT,source INTEGER); CREATE VIEW vod_visible AS SELECT * FROM vod',
  )
  db.prepare("INSERT INTO vod VALUES(1,'film','片/名',?,1)").run(
    JSON.stringify([
      { episodes: [0, 1, 2].map((n) => ({ url: 'https://example.org/' + n + '.mp4', label: String(n) })) },
    ]),
  )
  let active = 0,
    max = 0
  const launch = async () => {
    const app = express()
    app.use((req, res, next) => {
      res.locals.local = !req.get('test-lan')
      next()
    })
    const store = installDownloads(app, db, dir, async (_url, _work, out, signal, report) => {
      active++
      max = Math.max(active, max)
      try {
        report({ bytes: 1, done: 1, total: 2, merging: false }, 1)
        await wait(120, null, { signal })
        writeFileSync(out, 'fixture')
        return 7
      } finally {
        active--
      }
    })
    const server = await listenOnLoopback(app)
    const addr = server.address()
    assert(addr && typeof addr !== 'string')
    const url = 'http://127.0.0.1:' + addr.port + '/api/downloads'
    const post = async (body: object) =>
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-TVHub': '1' },
        body: JSON.stringify(body),
      })
    return {
      url,
      post,
      close: () => {
        server.close()
        store.close()
      },
    }
  }
  const a = await launch()
  assert.equal((await fetch(a.url, { headers: { 'test-lan': '1' } })).status, 403)
  assert.equal((await fetch(a.url, { method: 'POST' })).status, 403)
  assert.equal(
    (await a.post({ action: 'add', film: 'film', paths: ['https://example.org/1.mp4'] })).status,
    400,
  )
  const batch = { action: 'add', film: 'film', paths: [0, 1, 2, 0].map((n) => '/media/v1-0-' + n + '.mp4') }
  const { jobs } = await (await a.post(batch)).json()
  assert.equal(jobs.length, 3)
  assert.equal(jobs[2].state, 'queued')
  await a.post({ action: 'pause', id: jobs[0].id })
  await wait(320)
  assert.equal(max, 2)
  a.close()
  const b = await launch()
  const q = await (await fetch(b.url)).json()
  assert.deepEqual(
    q.jobs.map((j: any) => j.state),
    ['paused', 'done', 'done'],
  )
  await b.post({ action: 'resume', id: jobs[0].id })
  await wait(200)
  const path = b.url + '/' + jobs[0].id + '/file'
  assert.equal(await (await fetch(path)).text(), 'fixture')
  await b.post({ action: 'remove', id: jobs[0].id })
  assert.equal(readFileSync(join(dir, jobs[0].file), 'utf8'), 'fixture')
  b.close()
  db.close()
})

test('字节范围只允许同文件连续偏移，拒绝不完整请求和受保护音轨', async () => {
  const list =
    '#EXTM3U\n#EXTINF:1,\n#EXT-X-BYTERANGE:200@10\nmovie.ts\n#EXTINF:2,\n#EXT-X-BYTERANGE:90\nmovie.ts\n#EXT-X-ENDLIST'
  const url = 'https://example.org/video/movie.ts'
  assert.deepEqual(parseDownloadList(list, base), {
    format: 'mpegts',
    pieces: [
      { url, start: 10, length: 200 },
      { url, start: 210, length: 90 },
    ],
  })
  assert.throws(() => parseDownloadList(list.replace('200@10', '200'), base), /偏移/)
  assert.throws(() => parseDownloadList(list.replace('movie.ts', 'other.ts'), base), /偏移/)
  assert.throws(() => parseDownloadList(list.replace('200@10', '0@10'), base), /分片格式/)
  const master =
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="en",DEFAULT=YES,URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=2000,AUDIO="en"\nmain.m3u8'
  assert.throws(
    () => parseDownloadList(master.replace('audio.m3u8', 'http://localhost/audio.m3u8'), base),
    /公网/,
  )
  const { planHls } = await import('../src/download-hls.ts')
  await assert.rejects(
    planHls(base, async (input) => ({
      base: input,
      body:
        input === base
          ? master
          : input.endsWith('audio.m3u8')
            ? '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"'
            : list,
    })),
    /加密/,
  )
})

test('真实 FFmpeg 将单文件 HLS 的字节范围与独立默认音轨合并，保留画面、音频及长度', async (t) => {
  if (ffmpeg === 'ffmpeg' && spawnSync(ffmpeg, ['-version']).status !== 0) {
    t.skip('缺少 FFmpeg')
    return
  }
  const dir = temp(t)
  const run = (...args: string[]) =>
    execFileSync(ffmpeg, ['-nostdin', '-loglevel', 'error', ...args], { cwd: dir, windowsHide: true })
  run(
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=128x72:rate=12',
    '-t',
    '6',
    '-c:v',
    'libx264',
    '-threads',
    '2',
    '-g',
    '12',
    '-sc_threshold',
    '0',
    '-f',
    'hls',
    '-hls_time',
    '1',
    '-hls_list_size',
    '0',
    '-hls_flags',
    'single_file',
    'video.m3u8',
  )
  run(
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=44100',
    '-t',
    '6',
    '-c:a',
    'aac',
    '-f',
    'hls',
    '-hls_list_size',
    '0',
    '-hls_time',
    '2',
    'audio.m3u8',
  )
  const master =
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="dub",NAME="alt",URI="ignore.m3u8"\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="dub",NAME="original",DEFAULT=YES,URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1500000,AUDIO="dub"\nvideo.m3u8'
  let ranges = 0
  const get: FetchMedia = async (url, _signal, range) => {
    if (url === base) return new Response(master)
    const file = url.split('/').pop()!
    const bytes = readFileSync(join(dir, file))
    if (file === 'video.ts') assert(range)
    if (!range) return new Response(bytes)
    const [, from, to] = range.match(/^bytes=(\d+)-(\d+)$/)!
    ranges++
    return new Response(bytes.subarray(+from, +to + 1), {
      status: 206,
      headers: { 'content-range': 'bytes ' + from + '-' + to + '/' + bytes.length },
    })
  }
  let verified = false
  await downloadMedia(
    base,
    join(dir, 'parts'),
    join(dir, 'movie.mp4'),
    new AbortController().signal,
    () => {},
    get,
    {
      id: 'phone-audio',
      verify: true,
      verified(v) {
        assert.equal(v.height, 72)
        assert(v.audio)
        assert(Math.abs(v.duration - 6) < 0.4)
        verified = true
      },
    },
  )
  assert(verified)
  assert(ranges >= 3)
  run('-i', 'movie.mp4', '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-')
})
