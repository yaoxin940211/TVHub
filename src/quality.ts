export type Preference = 'balanced' | 'smooth' | 'quality'
export type Health = {
  plays: number
  failures: number
  interruptions: number
  stalls: number
  switches: number
  firstMs: number
  success: number
  smooth: number
  height: number
  updated: number
  lastGood: number
  lastBad: number
}
export type ProbeResult = {
  ok: boolean
  ms: number
  speed?: number
  height?: number
  bitrate?: number
  seconds?: number
  cached?: number
  error?: string
  codec?: string
  hdr?: boolean
}
export type QualityInput = {
  height?: number | null
  codec?: string | null
  elapsed?: number | null
  successes?: number
  attempts?: number
  checked?: number
  error?: string
  health?: Health
  probe?: ProbeResult
  preferred?: boolean
  cached?: number
  last?: boolean
  local?: boolean
}
export function emptyHealth(): Health {
  return {
    plays: 0,
    failures: 0,
    interruptions: 0,
    stalls: 0,
    switches: 0,
    firstMs: 0,
    success: 0.8,
    smooth: 1,
    height: 0,
    updated: 0,
    lastGood: 0,
    lastBad: 0,
  }
}
export type Outcome = 'playing' | 'failure' | 'interruption' | 'stall' | 'switch'
export function record(h: Health, event: Outcome, at: number, first = 0, height = 0) {
  const weight = h.plays + h.failures + h.interruptions < 3 ? 0.5 : 0.28
  if (event === 'switch') h.switches++
  if (event === 'stall') {
    h.stalls++
    h.smooth *= 0.65
  }
  if (event === 'playing') {
    h.success += (1 - h.success) * weight
    h.smooth += (1 - h.smooth) * 0.35
    h.plays++
    h.lastGood = at
    if (first > 0) h.firstMs = Math.round(h.firstMs ? 0.7 * h.firstMs + 0.3 * first : first)
    if (height > 0) h.height = height
  }
  if (event === 'failure' || event === 'interruption') {
    if (event === 'failure') h.failures++
    else h.interruptions++
    h.success *= 1 - weight
    h.lastBad = at
  }
  h.updated = at
  return h
}
const weights = { balanced: [30, 25, 20, 15, 10], smooth: [30, 34, 21, 5, 10], quality: [24, 17, 9, 40, 10] }
const unit = (n: number) => Math.min(1, Math.max(0, n))
export function rank(input: QualityInput, mode: Preference = 'balanced', hevc = true, now = Date.now()) {
  if (input.local) return 500
  const { health: h, probe } = input
  const age = h ? unit(1 - (now - h.updated) / 86400000 / 7) : 0
  const ratio = input.attempts ? (input.successes || 0) / input.attempts : 0.72
  const success = h ? ratio * (1 - age) + h.success * age : ratio
  const ms = h?.firstMs || probe?.ms || input.elapsed || 2400
  const speed = probe?.speed
  const headroom = speed && probe?.bitrate ? (speed * 8) / probe.bitrate : undefined
  const smooth = (h?.smooth ?? 0.9) * (headroom ? unit(headroom / 1.45) : 1)
  const height = probe?.height || input.height || h?.height || 720
  const quality = unit(height / 2160) ** 0.55
  const unstable = h && h.lastBad > h.lastGood ? unit(1 - (now - h.lastBad) / 600000) : 0
  const penalties =
    (input.error ? 60 : 0) +
    (probe && !probe.ok ? 100 : 0) +
    ((input.codec || probe?.codec) === 'hevc' && !hevc ? 130 : 0)
  const components = [success, smooth, 1 / (1 + ms / 2300), quality, 1 - unstable]
  return (
    components.reduce((s, v, i) => s + v * weights[mode][i], 0) -
    penalties -
    20 * unstable +
    (input.preferred ? 6 : 0) +
    (input.last ? 4 : 0) +
    (probe?.ok ? 4 : 0) +
    unit(probe?.cached ?? input.cached ?? 0) * 12 +
    (speed ? unit(speed / 5000000) * 5 : 0)
  )
}
export function labelQuality(height?: number | null, codec?: string | null, hdr?: boolean) {
  return [height && (height >= 2160 ? '4K' : height + 'P'), codec === 'hevc' ? 'HEVC' : '', hdr ? 'HDR' : '']
    .filter(Boolean)
    .join(' · ')
}
export type Version = { audio?: string; edition?: string; kind?: string; resolution?: string; hdr?: boolean }
export function versionOf(...values: (string | undefined)[]): Version {
  const text = values.filter(Boolean).join(' ').normalize('NFKC')
  const audio = /双语|国粤|粤国|双音轨|多音轨/.test(text)
    ? '双语'
    : /粤语|粤配|广东话/.test(text)
      ? '粤语'
      : /国语|普通话|国配|中配/.test(text)
        ? '国语'
        : text.match(/英语|日语|韩语|法语|德语|俄语|西班牙语|泰语|意大利语|印度语|葡萄牙语/)?.[0] ||
          (/原声|原音/.test(text) ? '原声' : undefined)
  const edition = /导演剪辑|导演版/.test(text)
    ? '导演剪辑版'
    : /加长|扩展版/.test(text)
      ? '加长版'
      : /重制|修复/.test(text)
        ? '修复版'
        : /院线版/.test(text)
          ? '院线版'
          : undefined
  const kind = /预告|先导片|预览|抢先看/.test(text)
    ? '预告'
    : /花絮|幕后|彩蛋|特辑|片段/.test(text)
      ? '花絮'
      : /解说|速看|看完电影/.test(text)
        ? '解说'
        : /抢先版|枪版|(?:^|\W)(?:HD)?(?:CAM|TC)(?:\W|$)/i.test(text)
          ? '抢先版'
          : undefined
  const resolution = /4k|2160p/i.test(text)
    ? '4K'
    : /1080p/i.test(text)
      ? '1080P'
      : /720p/i.test(text)
        ? '720P'
        : /高清|蓝光|(?:^|\W)(?:BD|HD)/i.test(text)
          ? '高清'
          : undefined
  return { audio, edition, kind, resolution, hdr: /\bHDR(?:10)?\b/i.test(text) || undefined }
}
export function versionTags(v?: Version) {
  return v ? [v.kind, v.edition, v.audio, v.resolution, v.hdr ? 'HDR' : ''].filter(Boolean).join(' · ') : ''
}
export function compatible(a?: Version, b?: Version, secondsA = 0, secondsB = 0) {
  if (a?.kind !== b?.kind) return false
  if (a?.audio && b?.audio && a.audio !== b.audio) return false
  if (a?.edition !== b?.edition) return false
  return (
    !secondsA ||
    !secondsB ||
    Math.abs(secondsA - secondsB) <= Math.max(12, Math.min(secondsA, secondsB) * 0.05)
  )
}
export function episodeIssues(episodes: { key: string }[]) {
  const numbers = episodes
    .map((e) => /^n(\d+)(?:-\d+)?$/.exec(e.key))
    .filter(Boolean)
    .map((m) => Number(m![1]))
    .filter((n) => n >= 1 && n <= 10000)
  const ids = new Set(numbers)
  const max = numbers.reduce((m, n) => Math.max(m, n), 0)
  const missing: number[] = []
  for (let i = 1; i <= max && missing.length < 10; i++) if (!ids.has(i)) missing.push(i)
  return {
    missing,
    duplicates: numbers.length - ids.size,
    unsorted: numbers.some((n, i) => i > 0 && n < numbers[i - 1]),
  }
}
