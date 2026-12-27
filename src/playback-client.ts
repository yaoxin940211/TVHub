import type { PlaybackEvent } from './shared/playback'
import { isPhonePlayback } from './shared/phone'
import { ref } from 'vue'
import { rank, type QualityInput, type Preference, type ProbeResult } from './quality'
export const supportsHevc = !!window.MediaSource?.isTypeSupported('video/mp4; codecs="hvc1.1.6.L120.B0"')
let legacy = false
export async function playbackCall(action: string, data: object, signal?: AbortSignal) {
  if (legacy) throw Error('请重启 TVHub 服务')
  const response = await fetch('/api/playback/' + action, {
    method: 'POST',
    body: JSON.stringify(data),
    headers: { 'X-TVHub': '1', 'Content-Type': 'application/json' },
    keepalive: action === 'event',
    signal,
  })
  if (response.status === 404 && response.headers.get('content-type')?.includes('text/html')) legacy = true
  return response
}
export function bufferLeft(v: HTMLVideoElement) {
  for (let i = 0; i < v.buffered.length; i++)
    if (v.buffered.start(i) <= v.currentTime + 0.15 && v.buffered.end(i) > v.currentTime)
      return v.buffered.end(i) - v.currentTime
  return 0
}
export function playbackReport(video: HTMLVideoElement, path: string, started = performance.now()) {
  const temporary = isPhonePlayback(path)
  const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (v) =>
    v.toString(16).padStart(2, '0'),
  ).join('')
  let played = false,
    stall = 0,
    ended = false
  const controller = new AbortController()
  const send = (kind: PlaybackEvent['kind'], first?: number) => {
    if (ended) return
    void playbackCall('event', {
      kind,
      path,
      id,
      first,
      buffer: bufferLeft(video),
      height: video.videoHeight,
    } satisfies PlaybackEvent).catch(() => {})
  }
  const opt = { signal: controller.signal }
  video.addEventListener(
    'playing',
    () => {
      clearTimeout(stall)
      if (!played) {
        played = true
        send('playing', performance.now() - started)
      } else send('tick')
    },
    opt,
  )
  video.addEventListener(
    'pause',
    () => {
      clearTimeout(stall)
      if (played) send('pause')
    },
    opt,
  )
  video.addEventListener(
    'waiting',
    () => {
      if (!played || video.seeking || video.paused) return
      clearTimeout(stall)
      stall = window.setTimeout(() => {
        if (!video.paused && !video.seeking && video.readyState < 3) send('stall')
      }, 1500)
    },
    opt,
  )
  const timer = window.setInterval(() => {
    if (played && (temporary || (!video.paused && video.readyState >= 3)))
      send(video.paused ? 'pause' : 'tick')
  }, 10000)
  if (temporary)
    video.addEventListener(
      'ended',
      () => {
        send('stop')
        played = false
      },
      opt,
    )
  window.addEventListener(
    'pagehide',
    () => {
      send('stop')
      if (temporary) played = false
    },
    opt,
  )
  return {
    id,
    fail(switched = false) {
      send(played ? 'interruption' : 'failure')
      if (switched) send('switch')
    },
    stop() {
      clearInterval(timer)
      clearTimeout(stall)
      controller.abort()
      if (played || temporary) send('stop')
      ended = true
    },
  }
}

export const modeNames = { balanced: '智能均衡', smooth: '流畅优先', quality: '画质优先' }
export function playbackMode() {
  let initial = localStorage.getItem('tvhub.preference') as Preference
  if (!Object.hasOwn(modeNames, initial)) initial = 'balanced'
  return ref<Preference>(initial)
}
export function rememberMode(mode: Preference) {
  localStorage.setItem('tvhub.preference', mode)
}
export type Candidate = { path: string; input: QualityInput }
export function routePicker() {
  const tests = ref<Record<string, ProbeResult>>({})
  const measuring = ref(false)
  let active: AbortController | undefined
  let deep: AbortController | undefined
  function sort(list: Candidate[], mode: Preference) {
    const value = (v: Candidate) => rank({ ...v.input, probe: tests.value[v.path] }, mode, supportsHevc)
    return [...list].sort((a, b) => value(b) - value(a))
  }
  async function probe(item: Candidate, signal: AbortSignal, manual = false) {
    try {
      const response = await playbackCall('probe', { path: item.path, deep: manual }, signal)
      if (!response.ok) return
      const result: ProbeResult = await response.json()
      if (!signal.aborted) tests.value[item.path] = result
      return result
    } catch {
      return
    }
  }
  // Only wait briefly for a verified alternative. No probe result means
  // use the historical ranking and let the normal player connect directly.
  async function pick(list: Candidate[], mode: Preference, timeout = 900, verify = false) {
    const choices = sort(list, mode)
    if (!choices.length) return
    if ((!verify && choices.length === 1) || choices[0].input.local) return choices[0].path
    active?.abort()
    const control = (active = new AbortController())
    const candidates = choices.slice(0, 3)
    let timer = 0,
      settle = 0
    await new Promise<void>((resolve) => {
      timer = window.setTimeout(resolve, timeout)
      control.signal.addEventListener('abort', () => resolve(), { once: true })
      void Promise.all(
        candidates.map(async (c) => {
          const r = await probe(c, control.signal)
          if (r?.ok && !settle) settle = window.setTimeout(resolve, mode === 'quality' ? 160 : 55)
        }),
      ).then(() => resolve())
    })
    clearTimeout(timer)
    clearTimeout(settle)
    if (control.signal.aborted) return
    control.abort()
    return sort(choices, mode)[0].path
  }
  async function testAll(list: Candidate[]) {
    deep?.abort()
    const control = (deep = new AbortController())
    measuring.value = true
    const pending = [...list]
    async function worker() {
      while (!control.signal.aborted && pending.length) await probe(pending.shift()!, control.signal, true)
    }
    try {
      await Promise.all([worker(), worker(), worker()])
    } finally {
      if (deep === control) measuring.value = false
    }
  }
  function cancel() {
    active?.abort()
    deep?.abort()
    measuring.value = false
  }
  return { tests, measuring, sort, pick, testAll, cancel }
}
export function probeLabel(p?: ProbeResult, showHeight = true) {
  if (!p) return ''
  if (!p.ok) return '暂不可用'
  return [
    showHeight && p.height ? p.height + 'P' : '',
    p.speed ? (p.speed / 1048576).toFixed(1) + ' MB/s' : p.ms + ' ms',
    p.bitrate ? (p.bitrate / 1000000).toFixed(1) + ' Mbps' : '',
  ]
    .filter(Boolean)
    .join(' · ')
}
