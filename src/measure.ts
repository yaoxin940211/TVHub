import { Response } from 'undici'
import { readBytes, remotePool, checkUrl, reason } from './network.ts'
import type { FetchMedia } from './download-media.ts'
import type { ProbeResult } from './quality.ts'
import type { VideoCache } from './video-cache.ts'
import { bytes } from './runtime.ts'
import { inspect, windowState, playlistSeconds } from './media.ts'

const probeGet = remotePool(4)
const vodProbeGet = remotePool(4, 'vod')
const plans = new Map<string, { time: number; text: string; base: string }>()
const remembered = new Map<string, { time: number; result: ProbeResult }>()
const sampleSize = 128 * 1024
export function warmed(url: string, live: boolean) {
  const memo = plans.get(url)
  if (!memo || Date.now() - memo.time > (live ? 1500 : 18000)) return
  return Object.defineProperty(new Response(memo.text), 'url', { value: memo.base })
}
export function measured(url: string, live: boolean) {
  const memo = remembered.get(url)
  if (memo && Date.now() - memo.time < (memo.result.ok ? (live ? 45000 : 180000) : 20000)) return memo.result
}
type CheckOptions = {
  live?: boolean
  deep?: boolean
  cache?: VideoCache
  fetch?: FetchMedia
  force?: boolean
}
export async function measure(
  url: string,
  signal: AbortSignal,
  options: CheckOptions = {},
): Promise<ProbeResult> {
  const { live = false, deep = false, cache, fetch = live ? probeGet : vodProbeGet, force = false } = options
  const memo = measured(url, live)
  if (!force && memo && !deep) return memo
  const start = performance.now()
  let result: ProbeResult
  let sampleUrl = url,
    height: number | undefined,
    bitrate: number | undefined,
    seconds: number | undefined
  try {
    let current = url,
      ready = /\.mp4(?:\?|$)/i.test(url)
    const playlists = new Map<string, { text: string; base: string }>()
    for (let i = 0; !ready && i < 4; i++) {
      const r = await fetch(current, signal)
      const text = (await readBytes(r, 1024 * 1024)).toString()
      const base = r.url || current
      bytes('check', Buffer.byteLength(text))
      if (!text.trimStart().startsWith('#EXTM3U')) throw Error('无效清单')
      playlists.set(current, { text, base })
      const levels = [...text.matchAll(/^#EXT-X-STREAM-INF:(.+)\r?\n([^#\r\n]+)/gm)]
      if (levels.length) {
        const rate = (s: string) => Number(s.match(/\bBANDWIDTH=(\d+)/)?.[1]) || 0
        const best = levels.sort((a, b) => rate(b[1]) - rate(a[1]))[0]
        height = Number(best[1].match(/RESOLUTION=\d+x(\d+)/i)?.[1]) || undefined
        bitrate = rate(best[1]) || undefined
        current = checkUrl(best[2], base)
        continue
      }
      const parts = live
        ? windowState(text).segments
        : text
            .split(/\r?\n/)
            .map((x) => x.trim())
            .filter((x) => x && !x.startsWith('#'))
      if (!parts.length || !/^#EXTINF:/m.test(text)) throw Error('未找到视频分片')
      sampleUrl = checkUrl(live ? parts.at(-2) || parts[0] : parts[0], base)
      seconds = playlistSeconds(text) || undefined
      ready = true
    }
    if (!ready) throw Error('清单层级过深')
    const t = performance.now()
    let fragment = await fetch(sampleUrl, signal, 'bytes=0-' + (sampleSize - 1)).catch((e) => {
      if (!/HTTP (416|400)/.test(reason(e))) throw e
      return fetch(sampleUrl, signal)
    })
    if (/text\/html|application\/json/i.test(fragment.headers.get('content-type') || '')) {
      await fragment.body?.cancel()
      throw Error('视频地址返回网页')
    }
    const data = await readBytes(fragment, sampleSize, true)
    bytes('check', data.length)
    if (!data.length || /^\s*(?:<html|<!doctype|\{"error)/i.test(data.toString('ascii', 0, 64)))
      throw Error('视频分片不可用')
    const ms = Math.max(1, Math.round(performance.now() - start))
    const speed = Math.round((data.length * 1000) / Math.max(1, performance.now() - t))
    for (const [key, item] of playlists) {
      if (plans.size >= 48) plans.delete(plans.keys().next().value!)
      plans.set(key, { ...item, time: Date.now() })
    }
    const detail = deep && !height ? await inspect(data).catch(() => undefined) : undefined
    result = {
      ok: true,
      ms,
      speed,
      height: detail?.height || height,
      bitrate,
      seconds,
      hdr: detail?.hdr,
      codec: detail?.codec,
      cached: cache?.coverage(url),
    }
  } catch (e) {
    if (signal.aborted) throw signal.reason
    result = { ok: false, ms: Math.round(performance.now() - start), error: reason(e) }
  }
  if (remembered.size >= 1024) remembered.delete(remembered.keys().next().value!)
  remembered.set(url, { time: Date.now(), result })
  return result
}
