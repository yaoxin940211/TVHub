import { identityKey, type HlsKey } from './hls-key.ts'
import { checkUrl } from './network.ts'

export type Piece = { url: string; start?: number; length?: number; encryption?: { key: number; iv: string } }
export type Plan = {
  pieces: Piece[]
  keys?: HlsKey[]
  format: 'mpegts' | 'mov' | 'mp4'
  size?: number
  validator?: string
  audio?: { first: number; format: 'mpegts' | 'mov' | 'aac' }
}
type Rendition = { video: string; audio: string }
const maxPieces = 50000

function piece(url: string, spec?: string, previous?: Piece): Piece {
  if (spec === undefined) return { url }
  const match = /^(\d+)(?:@(\d+))?$/.exec(spec)
  if (!match) throw Error('不支持此字节范围分片格式')
  const length = Number(match[1])
  const start =
    match[2] !== undefined
      ? Number(match[2])
      : previous?.url === url && previous.length
        ? previous.start! + previous.length
        : NaN
  if (!length || length > 48 * 1024 * 1024 || !Number.isSafeInteger(start + length))
    throw Error('字节范围分片格式或偏移异常')
  return { url, start, length }
}

// Accept only finished, clear VOD. Never pass a playlist or remote address to FFmpeg.
export function parseDownloadList(body: string, base: string): Plan | string | Rendition {
  return parseHlsList(body, base)
}

export function parseHlsList(body: string, base: string, allowIdentity = false): Plan | string | Rendition {
  const lines = body
    .trim()
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (lines[0] !== '#EXTM3U') throw Error('无效的 HLS 清单')
  const keys: HlsKey[] = []
  const changes = new Map<number, number>()
  let segment = 0
  for (const line of lines) {
    if (!line.startsWith('#')) segment++
    if (allowIdentity && line.startsWith('#EXT-X-KEY:')) {
      const key = identityKey(line, base)
      changes.set(segment, key ? keys.push(key) - 1 : -1)
      continue
    }
    if (/^#EXT-X-(?:SESSION-)?KEY\b/i.test(line) && line !== '#EXT-X-KEY:METHOD=NONE')
      throw Error('不支持加密或受保护的视频')
    if (/^#EXT-X-(?:GAP|I-FRAMES-ONLY)\b/.test(line)) throw Error('暂不支持此分片格式')
  }
  const variants = lines.flatMap((s, i) =>
    s.startsWith('#EXT-X-STREAM-INF:')
      ? [
          {
            rate: Number(s.match(/[:,]BANDWIDTH=(\d+)/)?.[1] || 0),
            url: lines[i + 1],
            group: s.match(/\bAUDIO="([^"]+)"/)?.[1],
          },
        ]
      : [],
  )
  if (variants.length) {
    if (keys.length) throw Error('不支持加密主清单')
    const best = variants.sort((a, b) => b.rate - a.rate)[0]
    if (!best.url || best.url.startsWith('#')) throw Error('缺少子清单')
    const video = checkUrl(best.url, base)
    if (!best.group) return video
    const tracks = lines.filter(
      (s) =>
        s.startsWith('#EXT-X-MEDIA:') &&
        /\bTYPE=AUDIO\b/.test(s) &&
        s.match(/\bGROUP-ID="([^"]+)"/)?.[1] === best.group,
    )
    const preferred =
      tracks.find((s) => s.includes('DEFAULT=YES')) ??
      tracks.find((s) => s.includes('AUTOSELECT=YES')) ??
      tracks[0]
    if (!preferred) throw Error('独立音轨不存在')
    const external = preferred.match(/\bURI="([^"]+)"/)?.[1]
    if (!external && preferred.includes('URI=')) throw Error('独立音轨地址异常')
    return external ? { video, audio: checkUrl(external, base) } : video
  }
  if (!lines.includes('#EXT-X-ENDLIST')) throw Error('仅支持已结束的点播视频')
  const pieces: Piece[] = []
  let format: Plan['format'] = 'mpegts'
  let range: string | undefined
  let previous: Piece | undefined
  for (const line of lines) {
    if (line.startsWith('#EXT-X-MAP:')) {
      const url = line.match(/\bURI="([^"]+)"/)?.[1]
      const spec = line.match(/\bBYTERANGE="([^"]+)"/)?.[1]
      if (!url || pieces.length || (line.includes('BYTERANGE=') && !spec)) throw Error('不支持此初始化分片')
      format = 'mov'
      pieces.push(piece(checkUrl(url, base), spec))
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      if (range !== undefined) throw Error('字节范围分片格式异常')
      range = line.slice('#EXT-X-BYTERANGE:'.length)
    } else if (!line.startsWith('#')) {
      previous = piece(checkUrl(line, base), range, previous)
      pieces.push(previous)
      range = undefined
    }
  }
  const count = lines.filter((l) => l.startsWith('#EXTINF:')).length
  if (
    range !== undefined ||
    !count ||
    count + Number(format === 'mov') !== pieces.length ||
    pieces.length > maxPieces
  )
    throw Error('分片清单不完整或过长')
  if (!keys.length) return { pieces, format }
  if (format !== 'mpegts' || pieces.some((p) => p.length)) throw Error('仅支持整段加密的 TS 视频')
  const sequences = lines.filter((line) => line.startsWith('#EXT-X-MEDIA-SEQUENCE:'))
  const raw = sequences[0]?.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim() ?? '0'
  if (sequences.length > 1 || !/^\d{1,20}$/.test(raw) || BigInt(raw) + BigInt(count) > 2n ** 64n)
    throw Error('HLS 分片序号异常')
  const sequence = BigInt(raw)
  let key = -1
  for (const [i, part] of pieces.entries()) {
    key = changes.get(i) ?? key
    if (key >= 0)
      part.encryption = { key, iv: keys[key].iv ?? (sequence + BigInt(i)).toString(16).padStart(32, '0') }
  }
  return { pieces, format, keys }
}

type LoadList = (url: string) => Promise<{ body: string; base: string }>
export async function planHls(
  url: string,
  load: LoadList,
  planned?: (seconds: number) => void,
  allowIdentity = false,
): Promise<Plan> {
  let sound: string | undefined
  async function resolve(input: string, audio = false) {
    for (let i = 0; i < 4; i++) {
      const { body, base } = await load(input)
      const list = parseHlsList(body, base, allowIdentity && !audio && !sound)
      if (typeof list === 'string') {
        input = list
        continue
      }
      if ('video' in list) {
        if (audio || sound) throw Error('独立音轨嵌套过多')
        sound = list.audio
        input = list.video
        continue
      }
      if (!audio) {
        const duration = [...body.matchAll(/^#EXTINF:([0-9.]+)/gm)].reduce((n, m) => n + Number(m[1]), 0)
        if (Number.isFinite(duration) && duration > 0) planned?.(duration)
      }
      return list
    }
    throw Error('播放清单嵌套过多')
  }
  const main = await resolve(url)
  if (!sound) return main
  const track = await resolve(sound, true)
  if (main.pieces.length + track.pieces.length > maxPieces) throw Error('分片清单过长')
  const format =
    track.format === 'mov' ? 'mov' : /\.aac(?:\?|$)/i.test(track.pieces[0].url) ? 'aac' : 'mpegts'
  return { ...main, audio: { first: main.pieces.length, format }, pieces: main.pieces.concat(track.pieces) }
}
