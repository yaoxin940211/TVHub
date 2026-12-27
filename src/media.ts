import { shareMedia } from './shared-fetch.ts'
import { withMedia } from './egress.ts'
import type { Subject } from './shared/egress.ts'
import { ffprobe } from './ffmpeg.ts'
import { meter } from './traffic.ts'
import { warmed } from './measure.ts'
import { deviceName, trackStream } from './runtime.ts'
import { spawn } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import type { Express, RequestHandler, Request as MediaRequest, Response as MediaResponse } from 'express'
import { checkUrl, openMedia, readBytes, reason, remotePool } from './network.ts'
import { createTsReader } from './ts-reader.ts'
import type { VideoCache } from './video-cache.ts'

const inspectAuto = meter(remotePool(3), 'check')
const inspectDirect = meter(remotePool(3, 'direct-check'), 'check')
const playlistLimit = 1024 * 1024
function validate(text: string) {
  if (!text.trimStart().startsWith('#EXTM3U') || !/^#EXT-X-(STREAM-INF|TARGETDURATION)/m.test(text))
    throw Error('无效 HLS 清单')
}
export function rewrite(
  text: string,
  base: string,
  link: (url: string, manifest: boolean, segment: boolean) => string,
) {
  validate(text)
  let variant = false
  return text
    .split(/\r?\n/)
    .map((raw) => {
      const line = raw.trim()
      if (!line) return ''
      if (!line.startsWith('#')) {
        const path = link(checkUrl(line, base), variant, !variant)
        variant = false
        return path
      }
      if (line.startsWith('#EXT-X-STREAM-INF:')) variant = true
      if (line.startsWith('#EXT-X-CONTENT-STEERING:')) return ''
      const manifest = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF|RENDITION-REPORT):/.test(line)
      return line.replace(
        /\bURI="([^"]+)"/g,
        (_, url) => 'URI="' + link(checkUrl(url, base), manifest, line.startsWith('#EXT-X-MAP:')) + '"',
      )
    })
    .join('\n')
}

export function inspect(bytes: Buffer) {
  return new Promise<{ width: number; height: number; codec: string; hdr: boolean }>((resolve, reject) => {
    const p = spawn(
      ffprobe,
      [
        '-loglevel',
        'error',
        '-protocol_whitelist',
        'pipe',
        '-threads',
        '1',
        '-select_streams',
        'v:0',
        '-read_intervals',
        '%+#60',
        '-count_frames',
        '-show_entries',
        'stream=codec_name,width,height,nb_read_frames,color_transfer',
        '-of',
        'json',
        'pipe:0',
      ],
      { windowsHide: true, timeout: 4500 },
    )
    let out = ''
    p.stdin.on('error', () => {})
    p.on('error', () => reject(Error('未找到 ffprobe')))
    p.stdout.on('data', (b) => (out += b))
    p.stderr.resume()
    p.on('close', () => {
      try {
        const s = JSON.parse(out).streams[0]
        if (!(s.width && s.height && Number(s.nb_read_frames) > 0)) throw Error()
        resolve({
          width: s.width,
          height: s.height,
          codec: s.codec_name,
          hdr: ['smpte2084', 'arib-std-b67'].includes(s.color_transfer),
        })
      } catch {
        reject(Error('分片未解出视频帧'))
      }
    })
    p.stdin.end(bytes)
  })
}
export function windowState(text: string) {
  validate(text)
  if (text.includes('#EXT-X-ENDLIST')) throw Error('非直播或已结束')
  const sequence = Number(text.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m)?.[1] || 0)
  const target = Number(text.match(/^#EXT-X-TARGETDURATION:(\d+)/m)?.[1] || 8)
  const segments = text
    .trim()
    .split(/\r?\n/)
    .filter((s) => s.trim() && !s.startsWith('#'))
  if (!segments.length) throw Error('未找到视频分片')
  const stamp = text.match(/^#EXT-X-PROGRAM-DATE-TIME:(.+)/m)?.[1]
  if (stamp && Date.now() - Date.parse(stamp) > 86400000) throw Error('直播分片日期已过期')
  return { sequence, target, segments }
}
export function advanced(before: ReturnType<typeof windowState>, after: ReturnType<typeof windowState>) {
  return (
    after.sequence > before.sequence ||
    (after.sequence === before.sequence && after.segments.length > before.segments.length)
  )
}
export async function checkProgress(result: Awaited<ReturnType<typeof probe>>) {
  const r = await result.inspectGet(result.playlist, AbortSignal.timeout(10000))
  const next = windowState((await readBytes(r, playlistLimit)).toString())
  if (!advanced(result.window, next)) throw Error('直播清单停止更新')
}
export async function probe(url: string, directOnly = false) {
  // 子清单、分片和稍后的进度复检可能跨域，始终沿用入口频道的检测策略。
  const inspectGet = directOnly ? inspectDirect : inspectAuto
  const start = Date.now(),
    signal = AbortSignal.timeout(12500)
  for (let depth = 0; depth < 4; depth++) {
    const res = await inspectGet(url, signal)
    const text = (await readBytes(res, playlistLimit)).toString()
    validate(text)
    const levels = [...text.matchAll(/^#EXT-X-STREAM-INF:(.*)\r?\n([^#\r\n]+)/gm)]
    if (levels.length) {
      const rate = (s: string) => Number(s.match(/BANDWIDTH=(\d+)/)?.[1] || 0)
      levels.sort((a, b) => rate(b[1]) - rate(a[1]))
      url = checkUrl(levels[0][2], res.url)
      continue
    }
    const window = windowState(text)
    const { segments } = window
    const init = text.match(/^#EXT-X-MAP:.*URI="([^"]+)"/m)?.[1]
    const fetchPart = async (path: string) =>
      readBytes(await inspectGet(checkUrl(path, res.url), signal), 512 * 1024, true)
    const parts = await Promise.all([...(init ? [init] : []), segments.at(-2) || segments[0]].map(fetchPart))
    const elapsed = Date.now() - start
    return { ...(await inspect(Buffer.concat(parts))), elapsed, window, playlist: res.url, inspectGet }
  }
  throw Error('嵌套清单过多')
}

// Some clients report only a position. Learn the duration from the playlist already being played.
const lengths = new Map<string, number>()
export function knownDuration(path: string) {
  return lengths.get(path) || 0
}
export function playlistSeconds(text: string) {
  if (!text.includes('#EXT-X-ENDLIST')) return 0
  let seconds = 0
  for (const part of text.matchAll(/^#EXTINF:([\d.]+)/gm)) seconds += Number(part[1])
  return Number.isFinite(seconds) ? seconds : 0
}
// Only issue short-lived references for resources in a registered channel's playlist.
type Source = string | { url: string; name: string; line: string } | undefined
const address = (source: Source) => (typeof source === 'string' ? source : source?.url)
export function installMedia(
  app: Express,
  resolve: (id: number) => Source,
  vod: (key: string) => Source,
  live?: (id: string) => string[],
  fetchMedia = openMedia,
  cache?: VideoCache,
  playbackFile?: (key: string, req: MediaRequest, res: MediaResponse) => string | undefined,
  channelName?: (id: string) => string | undefined,
) {
  const secret = randomBytes(32)
  const vodGet = meter(fetchMedia === openMedia ? remotePool(6, 'vod') : fetchMedia, 'vod')
  const liveGet = shareMedia(meter(fetchMedia, 'live'))
  const manifests = shareMedia(vodGet)
  const cached = shareMedia(cache?.wrap(vodGet) ?? vodGet)
  const ts = fetchMedia === openMedia ? meter(remotePool(10, 'vod'), 'vod') : vodGet
  const readTs = createTsReader(ts, cache?.wrap(ts))
  const refs = new Map<
    string,
    {
      url: string
      manifest: boolean
      expires: number
      onDemand: boolean
      info: Subject
      source?: string
      cacheable: boolean
    }
  >()
  function link(url: string, manifest: boolean, info: Subject, source?: string, cacheable = false) {
    const onDemand = info.kind === '点播'
    // HLS clients compare overlapping segment URLs when refreshing a live window.
    const key = createHmac('sha256', secret)
      .update(JSON.stringify([info.kind, info.name, info.line, manifest, cacheable, url]))
      .digest('base64url')
    refs.delete(key)
    refs.set(key, {
      url,
      manifest,
      onDemand,
      info,
      cacheable,
      source: manifest ? source : undefined,
      expires: Date.now() + (manifest || onDemand ? 86400000 : 300000),
    })
    if (refs.size > 50000) refs.delete(refs.keys().next().value!)
    const ext = new URL(url).pathname.match(/\.(?:ts|m4s|mp4|aac)$/i)?.[0].toLowerCase()
    return '/media/' + key + (manifest ? '.m3u8' : ext || '')
  }
  setInterval(() => {
    for (const [k, v] of refs) if (v.expires < Date.now()) refs.delete(k)
  }, 60000).unref()
  // The first request can race two providers. HLS reloads must then stick
  // to the winning timeline unless its playlist fails or stops advancing.
  const winners = new Map<
    string,
    { url: string; at: number; window?: ReturnType<typeof windowState>; advancedAt: number }
  >()
  app.get('/live/:id.m3u8', async (req, res) => {
    const urls = live?.(req.params.id) || []
    const info: Subject = { kind: '直播', name: channelName?.(req.params.id) || '电视直播', line: 'M3U' }
    const cancel = new AbortController()
    res.on('close', () => cancel.abort())
    trackStream(
      req.socket.remoteAddress || '',
      deviceName(req.get('User-Agent') || ''),
      '直播',
      info.name,
      'M3U',
    )
    const client =
      req.params.id + '/' + req.socket.remoteAddress + '/' + deviceName(req.get('User-Agent') || '')
    const last = winners.get(client)
    const fixed = last && last.at > Date.now() - 120000 && urls.includes(last.url) ? last : undefined
    const remaining = urls.filter((u) => u !== fixed?.url)
    const batches = fixed ? [[fixed.url]] : []
    while (remaining.length) batches.push(remaining.splice(0, 2))
    for (const batch of batches) {
      if (cancel.signal.aborted) return
      const round = new AbortController()
      const signal = AbortSignal.any([cancel.signal, round.signal, AbortSignal.timeout(4500)])
      try {
        const winner = await Promise.any(
          batch.map(async (url) => {
            const remote = await withMedia(info, () => liveGet(url, signal))
            const text = (await readBytes(remote, playlistLimit)).toString()
            const window = /^#EXT-X-STREAM-INF:/m.test(text) ? undefined : windowState(text)
            const same = window && fixed?.url === url && fixed.window && !advanced(fixed.window, window)
            const advancedAt = same ? fixed!.advancedAt : Date.now()
            if (window && same && Date.now() - advancedAt > Math.max(18000, window.target * 3500))
              throw Error('直播清单停止更新')
            const body = rewrite(text, remote.url, (u, m) => link(u, m, info))
            return { url, body, window, advancedAt }
          }),
        )
        winners.delete(client)
        winners.set(client, {
          url: winner.url,
          at: Date.now(),
          window: winner.window,
          advancedAt: winner.advancedAt,
        })
        if (winners.size > 400) winners.delete(winners.keys().next().value!)
        return res.set('Cache-Control', 'no-store').type('application/vnd.apple.mpegurl').send(winner.body)
      } catch {
      } finally {
        round.abort()
      }
    }
    res.sendStatus(urls.length ? 502 : 404)
  })
  const serve: RequestHandler = async (req, res) => {
    const requested = String(res.locals.mediaKey ?? req.params.key)
    if (/^v\d+-\d+-\d+\.p?[a-f0-9]{24}\.mp4$/.test(requested)) {
      const file = playbackFile?.(requested, req, res)
      if (!file) return res.sendStatus(404)
      trackStream(
        req.socket.remoteAddress || '',
        deviceName(req.get('User-Agent') || ''),
        '点播',
        res.locals.playbackTitle || '影视点播',
        '本地成片',
      )
      res.set('Cache-Control', 'private, no-store').type('video/mp4')
      res.sendFile(file, { cacheControl: false, dotfiles: 'allow' }, (error) => {
        if (!error || res.destroyed) return
        if (res.headersSent) return res.destroy()
        res.sendStatus('status' in error && error.status === 416 ? 416 : 404)
      })
      return
    }
    const key = requested.replace(/\.(?:m3u8|mp4|ts|m4s|aac)$/, '')
    const onDemand = /^v\d+-\d+-\d+$/.test(key)
    const root = onDemand ? vod(key) : /^\d+$/.test(key) ? resolve(+key) : undefined
    const entry = onDemand ? address(root) : undefined
    const mp4 = !!entry && /\.mp4(?:\?|$)/i.test(entry)
    const info: Subject = {
      kind: onDemand ? '点播' : '直播',
      name:
        typeof root === 'object'
          ? root.name
          : res.locals.playbackTitle || (onDemand ? '影视点播' : '电视直播'),
      line: typeof root === 'object' ? root.line : res.locals.playbackSource || '网页 / 客户端',
    }
    const item = root
      ? {
          url: address(root),
          info,
          manifest: !mp4,
          onDemand,
          cacheable: mp4,
          source: onDemand ? '/media/' + key + '.m3u8' : undefined,
        }
      : refs.get(key)
    if (!item?.url) return res.sendStatus(404)
    trackStream(
      req.socket.remoteAddress || '',
      deviceName(req.get('User-Agent') || ''),
      item.info.kind,
      res.locals.playbackTitle || item.info.name,
      res.locals.playbackSource || item.info.line,
    )
    const ctrl = new AbortController()
    res.on('close', () => ctrl.abort())
    const signal = AbortSignal.any([
      ctrl.signal,
      AbortSignal.timeout(mp4 ? 14400000 : item.manifest ? (item.onDemand ? 20000 : 12000) : 30000),
    ])
    try {
      if (entry && !mp4 && res.locals.infuseFile) {
        const sent = await withMedia(item.info, () =>
          readTs(req, res, entry, ctrl.signal, (seconds) => {
            if (item.source) lengths.set(item.source, seconds)
            if (lengths.size > 2000) lengths.delete(lengths.keys().next().value!)
          }),
        )
        if (sent) return
      }
      const range = req.headers.range
      // The client asks for offsets in the rewritten playlist, not the upstream file.
      const get =
        item.cacheable && req.method === 'GET'
          ? cached
          : item.onDemand
            ? item.manifest
              ? manifests
              : vodGet
            : liveGet
      const r =
        (item.manifest && warmed(item.url, !item.onDemand)) ||
        (await withMedia(item.info, () =>
          get(
            item.url!,
            signal,
            !item.manifest && range && /^bytes=\d*-\d*$/.test(range) ? range : undefined,
          ),
        ))
      res.set('Cache-Control', 'no-store')
      if (item.manifest) {
        const text = (await readBytes(r, playlistLimit)).toString()
        const vodList = item.onDemand && /^#EXT-X-(ENDLIST|PLAYLIST-TYPE:VOD)/m.test(text)
        const parts: string[] = []
        const out = rewrite(text, r.url, (url, manifest, segment) => {
          if (vodList && segment) parts.push(url)
          return link(url, manifest, item.info, item.source, vodList && segment)
        })
        if (cache && item.source && parts.length && !/^#EXT-X-(?:KEY|BYTERANGE):/m.test(text)) {
          const root = entry || address(vod(item.source.slice(7).replace(/\.m3u8$/, '')))
          if (root) cache.remember(root, parts, /^#EXT-X-MAP:/m.test(text) ? parts[0] : '')
        }
        if (item.source) {
          const seconds = playlistSeconds(text)
          if (seconds > 0) lengths.set(item.source, seconds)
          if (lengths.size > 2000) lengths.delete(lengths.keys().next().value!)
        }
        const body = Buffer.from(out)
        res.type('application/vnd.apple.mpegurl').set('Accept-Ranges', 'bytes')
        const ranges = req.range(body.length)
        if (ranges === -1)
          return res
            .status(416)
            .set('Content-Range', 'bytes */' + body.length)
            .end()
        if (Array.isArray(ranges) && ranges.type === 'bytes' && ranges.length === 1) {
          const { start, end } = ranges[0]
          return res
            .status(206)
            .set('Content-Range', `bytes ${start}-${end}/${body.length}`)
            .send(body.subarray(start, end + 1))
        }
        return res.send(body)
      }
      const mime = /\.ts$/i.test(new URL(item.url).pathname) ? 'video/mp2t' : 'application/octet-stream'
      res.status(r.status).type(mp4 ? 'video/mp4' : mime)
      if (r.headers.has('content-length') && !r.headers.has('content-encoding'))
        res.set('content-length', r.headers.get('content-length')!)
      for (const h of ['content-range', 'accept-ranges']) if (r.headers.has(h)) res.set(h, r.headers.get(h)!)
      const { pipeline } = await import('node:stream/promises')
      await pipeline(r.body!, res)
    } catch (e) {
      if (res.headersSent || ctrl.signal.aborted) res.destroy()
      else {
        res.removeHeader('Content-Range')
        res.removeHeader('Content-Length')
        res
          .status(502)
          .type('application/json')
          .json({ error: reason(e) })
      }
    }
  }
  app.get(['/media/:key', '/emby/media/:key'], serve)
  return serve
}
