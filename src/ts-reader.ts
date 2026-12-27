import type { Request, Response } from 'express'
import { once } from 'node:events'
import { segmentDecoder, type HlsKey } from './hls-key.ts'
import type { FetchMedia } from './download-media.ts'
import { parseHlsList } from './download-hls.ts'
import { readBytes } from './network.ts'

const packet = 188
const wrap = 2 ** 33
const empty = Buffer.alloc(packet, 255)
empty.set([0x47, 0x1f, 0xff, 0x10])
type Segment = { key?: HlsKey; iv?: string; url: string; time: number; start: number; end: number }
type Index = { parts: Segment[]; seconds: number; size: number }

async function decodeSegment(part: Segment, data: Buffer, get: FetchMedia) {
  if (!part.key) return data
  const decoder = await segmentDecoder(part.key, part.iv!, get)
  try {
    return Buffer.concat([decoder.update(data), decoder.final()])
  } catch {
    throw Error('无法读取 HLS 分片')
  }
}

// Position TS packets on a stable byte timeline so a player can seek without
// having to measure hundreds of remote files first. Empty slots are MPEG null packets.
async function indexFor(url: string, get: FetchMedia): Promise<Index | undefined> {
  let rate = 0
  const signal = AbortSignal.timeout(14000)
  for (let depth = 0; depth < 4; depth++) {
    const r = await get(url, signal)
    const text = (await readBytes(r, 1024 * 1024)).toString()
    let list
    const base = r.url || url
    try {
      list = parseHlsList(text, base, true)
    } catch {
      return
    }
    if (typeof list === 'string') {
      for (const m of text.matchAll(/^#EXT-X-STREAM-INF:.*?\bBANDWIDTH=(\d+)/gm))
        rate = Math.max(rate, Number(m[1]))
      url = list
      continue
    }
    if ('video' in list || list.format !== 'mpegts' || list.pieces.some((piece) => piece.length)) return
    const durations = Array.from(text.matchAll(/^#EXTINF:([\d.]+)/gm), (m) => Number(m[1]))
    if (durations.length !== list.pieces.length || durations.some((t) => !(t > 0 && t <= 60))) return
    const bytesPerSec = Math.min(5000000, Math.max(1050000, (rate * 3) / 8))
    const keys = list.keys
    let seconds = 0,
      size = 0
    const parts = list.pieces.map(({ url, encryption }, i) => {
      const start = size,
        time = seconds
      seconds += durations[i]
      size += Math.ceil((Math.max(1, durations[i]) * bytesPerSec) / packet) * packet
      return { url, time, start, end: size, key: encryption && keys![encryption.key], iv: encryption?.iv }
    })
    return { parts, seconds, size }
  }
}

// HLS discontinuities can reset timestamps to zero. Shift PTS, DTS and PCR
// together to keep audio and video on the same clock after concatenation.
function pts(b: Buffer, i: number) {
  return (
    (b[i] & 14) * 2 ** 29 + b[i + 1] * 2 ** 22 + (b[i + 2] & 254) * 2 ** 14 + b[i + 3] * 128 + (b[i + 4] >> 1)
  )
}
function shift(b: Buffer, i: number, delta: number) {
  const n = (pts(b, i) + delta + wrap) % wrap
  b[i] = (b[i] & 241) | ((Math.floor(n / 2 ** 30) & 7) << 1)
  b[i + 1] = n / 2 ** 22
  b[i + 2] = ((n / 2 ** 15) << 1) | 1
  b[i + 3] = n / 128
  b[i + 4] = (n << 1) | 1
}
function payload(b: Buffer, i: number) {
  if (!(b[i + 1] & 64) || !(b[i + 3] & 16)) return 0
  const j = i + 4 + (b[i + 3] & 32 ? b[i + 4] + 1 : 0)
  if (j + 14 > i + packet || b[j] || b[j + 1] || b[j + 2] !== 1 || !(b[j + 7] & 128)) return 0
  return j
}
export function alignTs(data: Buffer, time: number) {
  if (data.length < packet || data.length % packet !== 0) throw Error('无效的 TS 分片')
  let delta: number | undefined
  for (let i = 0; i < data.length; i += packet) {
    if (data[i] !== 71) throw Error('无效的 TS 数据包')
    const j = payload(data, i)
    if (j && (data[j + 3] & 240) === 224 && delta === undefined)
      delta = (Math.round((time + 2) * 90000) % wrap) - pts(data, j + 9)
  }
  if (delta === undefined) return
  for (let i = 0; i < data.length; i += packet) {
    const j = payload(data, i)
    if (j) {
      shift(data, j + 9, delta)
      if (data[j + 7] & 64 && j + 19 <= i + packet) shift(data, j + 14, delta)
    }
    if (data[i + 3] & 32 && data[i + 4] >= 7 && data[i + 5] & 16) {
      const pcr = data.readUInt32BE(i + 6) * 2 + (data[i + 10] >> 7)
      const n = (pcr + delta + wrap) % wrap
      data.writeUInt32BE(Math.floor(n / 2), i + 6)
      data[i + 10] = (data[i + 10] & 127) | ((n & 1) << 7)
    }
  }
}

// Produce only the requested slice, in small blocks so TCP backpressure
// limits memory even when the app opens several simultaneous range requests.
export function* packetBlocks(data: Buffer, size: number, from: number, to: number) {
  if (data.length > size) throw Error('分片码率超出兼容播放范围')
  const count = data.length / packet,
    total = size / packet
  let pos = Math.floor(from / packet)
  while (pos * packet < to) {
    const end = Math.min(pos + 512, Math.ceil(to / packet))
    const buf = Buffer.alloc((end - pos) * packet, empty)
    const a = Math.ceil((pos * count) / total),
      z = Math.ceil((end * count) / total)
    for (let j = a; j < z; j++) {
      data.copy(buf, (Math.floor((j * total) / count) - pos) * packet, j * packet, (j + 1) * packet)
    }
    yield buf.subarray(Math.max(0, from - pos * packet), to - pos * packet)
    pos = end
  }
}

export function createTsReader(get: FetchMedia, getSegment: FetchMedia = get) {
  const indexes = new Map<string, { until: number; index: Promise<Index | undefined> }>()
  const cache = new Map<Segment, Buffer>()
  let bytes = 0
  async function load(part: Segment, signal: AbortSignal) {
    const saved = cache.get(part)
    if (saved) return saved
    const read = async () => {
      const r = await getSegment(part.url, AbortSignal.any([signal, AbortSignal.timeout(40000)]))
      return readBytes(r, Math.min(32 * 1024 * 1024, part.end - part.start + (part.key ? 16 : 0)))
    }
    const body = await read().catch((err) => {
      if (signal.aborted || /HTTP 4|响应过大/.test(err.message)) throw err
      return read()
    })
    signal.throwIfAborted()
    const data = await decodeSegment(part, body, get)
    signal.throwIfAborted()
    if (data.length > part.end - part.start) throw Error('分片码率超出兼容播放范围')
    alignTs(data, part.time)
    if (!cache.has(part)) {
      cache.set(part, data)
      bytes += data.length
      while (bytes > 48 * 1024 * 1024 || cache.size > 48) {
        const first = cache.keys().next().value!
        bytes -= cache.get(first)!.length
        cache.delete(first)
      }
    }
    return data
  }
  return async (
    req: Request,
    res: Response,
    url: string,
    signal: AbortSignal,
    remember: (s: number) => void,
  ) => {
    let entry = indexes.get(url)
    if (!entry || entry.until < Date.now()) {
      if (indexes.size >= 12) indexes.delete(indexes.keys().next().value!)
      entry = { until: Date.now() + 600000, index: indexFor(url, get) }
      indexes.set(url, entry)
      entry.index.catch(() => {
        if (indexes.get(url) === entry) indexes.delete(url)
      })
    }
    const index = await entry.index
    if (!index) return false
    const { size, parts, seconds } = index
    remember(seconds)
    const ranges = req.range(size)
    if (ranges === -1) {
      res
        .status(416)
        .set('Content-Range', 'bytes */' + size)
        .end()
      return true
    }
    const range =
      Array.isArray(ranges) && ranges.type === 'bytes' && ranges.length === 1 ? ranges[0] : undefined
    const start = range?.start ?? 0,
      end = range?.end ?? size - 1
    if (range) res.status(206).set('Content-Range', `bytes ${start}-${end}/${size}`)
    res.type('video/mp2t').set({
      'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1),
      'Cache-Control': 'no-store',
    })
    if (req.method === 'HEAD') {
      res.end()
      return true
    }
    const next = new Map<number, Promise<Buffer>>()
    for (let i = parts.findIndex((p) => p.end > start); i < parts.length && parts[i].start <= end; i++) {
      signal.throwIfAborted()
      for (let j = i; j < Math.min(i + 8, parts.length) && parts[j].start <= end; j++) {
        if (!next.has(j)) {
          const result = load(parts[j], signal)
          result.catch(() => {})
          next.set(j, result)
        }
      }
      // Infuse probes the end of the file for its duration during startup.
      if (i === 0 && end === size - 1 && parts.length > 8) void load(parts.at(-1)!, signal).catch(() => {})
      const data = await next.get(i)!
      next.delete(i)
      const part = parts[i]
      for (const chunk of packetBlocks(
        data,
        part.end - part.start,
        Math.max(0, start - part.start),
        Math.min(end + 1, part.end) - part.start,
      )) {
        signal.throwIfAborted()
        if (!res.write(chunk)) await once(res, 'drain', { signal })
      }
    }
    res.end()
    return true
  }
}
