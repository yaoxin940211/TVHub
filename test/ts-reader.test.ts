import { createCipheriv, randomBytes } from 'node:crypto'
import express, { type Request, type Response as ResponseType } from 'express'
import { Response } from 'undici'
import { listenOnLoopback } from './helpers/listen.ts'
import { parseDownloadList } from '../src/download-hls.ts'

import test from 'node:test'
import assert from 'node:assert/strict'
import { alignTs, packetBlocks, createTsReader } from '../src/ts-reader.ts'

test('TS 任意字节跳转与连续读取一致，补包不覆盖音视频', () => {
  const data = Buffer.alloc(188 * 873)
  for (let i = 0; i < data.length; i += 188) {
    data[i] = 0x47
    data.writeUInt32BE(i, i + 4)
  }
  const size = 188 * 3561
  const read = (start: number, end: number) => Buffer.concat([...packetBlocks(data, size, start, end)])
  const full = read(0, size)
  const chunks = []
  for (let i = 0; i < size; i += 188) if (!full[i + 1]) chunks.push(full.subarray(i, i + 188))
  assert.deepEqual(Buffer.concat(chunks), data)
  for (const [a, b] of [
    [0, 1],
    [529, 188004],
    [92412, 188 * 512 + 5],
    [size - 1501, size],
  ]) {
    assert.deepEqual(read(a, b), full.subarray(a, b))
  }
  assert.throws(() => alignTs(Buffer.alloc(188), 0))
})
test('TS 分片时钟从零重启后，视频显示时间与节目时钟一起移动', () => {
  const b = Buffer.alloc(188)
  b.set([0x47, 0x41, 0, 0x30, 7, 16, 0, 0, 0, 0, 126, 0, 0, 0, 1, 224, 0, 0, 128, 128, 5, 33, 0, 1, 0, 1])
  alignTs(b, 2733.52)
  const clock = b.readUInt32BE(6) * 2 + (b[10] >> 7)
  assert.equal(clock, Math.round(2735.52 * 90000))
  const pts = (b[21] & 14) * 2 ** 29 + b[22] * 2 ** 22 + (b[23] >> 1) * 2 ** 15 + b[24] * 128 + (b[25] >> 1)
  assert.equal(pts, clock)
})

test('Infuse 播放标准 AES-128 HLS，支持跳读、轮换和恢复明文，默认下载解析仍限明文', async (t) => {
  const url = 'https://example.org/movie/index.m3u8'
  const playlist = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:1',
    '#EXT-X-MEDIA-SEQUENCE:42',
    '#EXT-X-KEY:METHOD=AES-128,URI="a.key",IV=0x00000000000000000000000000000000',
    '#EXTINF:1,',
    'a.ts',
    '#EXT-X-KEY:URI="b.key",KEYFORMAT="identity",METHOD=AES-128',
    '#EXTINF:1,',
    'b.ts',
    '#EXTINF:1,',
    'c.ts',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:1,',
    'd.ts',
    '#EXT-X-ENDLIST',
  ].join('\n')
  assert.throws(() => parseDownloadList(playlist, url), /加密/)
  const keys = [randomBytes(16), randomBytes(16)]
  const packets = Array.from({ length: 4 }, (_, i) => {
    const b = Buffer.alloc(188, i + 1)
    b.set([0x47, 0, 0, 0x10])
    return b
  })
  const bodies = new Map<string, Buffer | string>([
    ['index.m3u8', playlist],
    ['a.key', keys[0]],
    ['b.key', keys[1]],
    ['d.ts', packets[3]],
  ])
  for (let i = 0; i < 3; i++) {
    const iv = Buffer.alloc(16)
    if (i) iv.writeUInt32BE(42 + i, 12)
    const cipher = createCipheriv('aes-128-cbc', keys[i ? 1 : 0], iv)
    bodies.set('abc'[i] + '.ts', Buffer.concat([cipher.update(packets[i]), cipher.final()]))
  }
  const calls: string[] = []
  const reader = createTsReader(async (input) => {
    assert.match(input, /^https:\/\/example\.org\/movie\//)
    const name = input.split('/').at(-1)!
    calls.push(name)
    return new Response(bodies.get(name)!)
  })
  const app = express()
  app.get('/stream', async (req, res) => {
    if (!(await reader(req, res, url, new AbortController().signal, () => {}))) res.sendStatus(415)
  })
  const server = await listenOnLoopback(app)
  t.after(() => {
    server.close()
  })
  const addr = server.address()
  assert(addr && typeof addr !== 'string')
  const path = 'http://127.0.0.1:' + addr.port + '/stream'
  const head = await fetch(path, { method: 'HEAD' })
  assert.equal(head.status, 200)
  const stride = Number(head.headers.get('content-length')) / 4
  for (const i of [2, 0, 1, 3]) {
    const start = stride * i
    const r = await fetch(path, { headers: { Range: 'bytes=' + start + '-' + (start + 187) } })
    assert.equal(r.status, 206)
    assert.equal(r.headers.get('content-type'), 'video/mp2t')
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), packets[i])
  }
  assert.equal(calls.filter((x) => x === 'b.key').length, 1)
})

test('Infuse 不请求 DRM、无效声明和内网地址的 HLS 密钥', async () => {
  for (const tag of [
    'METHOD=SAMPLE-AES,URI="key"',
    'METHOD=AES-128,URI="key",KEYFORMAT="com.apple.streamingkeydelivery"',
    'METHOD=AES-128,URI="http://127.0.0.1/key"',
    'METHOD=AES-128,URI="key",IV=bad',
    'METHOD=AES-128,URI="key",URI="other"',
  ]) {
    let requests = 0
    const reader = createTsReader(async () => {
      requests++
      return new Response('#EXTM3U\n#EXT-X-KEY:' + tag + '\n#EXTINF:1,\npart.ts\n#EXT-X-ENDLIST')
    })
    assert.equal(
      await reader(
        {} as Request,
        {} as ResponseType,
        'https://example.org/a.m3u8',
        new AbortController().signal,
        () => {},
      ),
      false,
    )
    assert.equal(requests, 1)
  }
})
