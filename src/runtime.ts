import { DatabaseSync } from 'node:sqlite'
import { cpus, freemem, totalmem } from 'node:os'
import { statfs } from 'node:fs/promises'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { Express } from 'express'
import { emptyHealth, record, type Outcome, type Health } from './quality.ts'

export type Metric = 'live' | 'vod' | 'download' | 'sync' | 'check' | 'poster' | 'out' | 'cache' | 'merged'
const counters = () => ({
  live: 0,
  vod: 0,
  download: 0,
  sync: 0,
  check: 0,
  poster: 0,
  out: 0,
  cache: 0,
  merged: 0,
})
const totals = counters()
const samples: Array<ReturnType<typeof counters> & { at: number }> = []
const events: { at: number; kind: string; message: string }[] = []
const health = new Map<string, Health>()
const pending = new Set<string>()
const delays = monitorEventLoopDelay({ resolution: 25 })
const sessionTimeout = 40000
const sessions = new Map<
  string,
  {
    ip: string
    device: string
    name: string
    line: string
    mode: string
    at: number
    state: string
    height: number
    buffer: number
  }
>()
const streams = new Map<
  string,
  {
    ip: string
    device: string
    name: string
    line: string
    mode: string
    at: number
    state: string
    height: number
    buffer: number
  }
>()
const syncState = new Map<
  number,
  { at: number; added: number; changed: number; removed: number; error: string; elapsed: number }
>()
let store: DatabaseSync | undefined,
  activeUntil = 0
let cpu = process.cpuUsage(),
  last = performance.now(),
  cpuPercent = 0,
  lag = 0
let timer: NodeJS.Timeout | undefined
let previous = counters()
let mediaClients = 0

export function bytes(key: Metric, n: number) {
  if (n > 0 && Number.isFinite(n)) totals[key] += n
}
export function redact(message: string) {
  return message
    .replace(/https?:\/\/\S+/gi, '[地址]')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 200)
}
export function logEvent(kind: string, message: string) {
  events.unshift({ at: Date.now(), kind, message: redact(message) })
  if (events.length > 200) events.length = 200
}
export function syncResult(
  id: number,
  result: { added: number; changed: number; removed: number; error: string; elapsed: number },
) {
  syncState.set(id, { at: Date.now(), ...result, error: redact(result.error) })
  if (syncState.size > 500) syncState.delete(syncState.keys().next().value!)
}
export function feedback(key: string, kind: Outcome, first = 0, height = 0) {
  if (!health.has(key) && health.size >= 4000) {
    const oldest = health.keys().next().value!
    health.delete(oldest)
    pending.delete(oldest)
  }
  const h = health.get(key) ?? emptyHealth()
  health.delete(key)
  health.set(key, record(h, kind, Date.now(), first, height))
  pending.add(key)
}
export function history(key: string) {
  return health.get(key)
}
export function pressure(now = Date.now()): 0 | 1 | 2 {
  // A recovery heartbeat clears only that player's stall. Expire disconnected players.
  for (const device of sessions.values())
    if (device.state === '缓冲中' && now - device.at < sessionTimeout) return 2
  return now < activeUntil || mediaClients > 0 ? 1 : 0
}
function prioritize() {
  activeUntil = Date.now() + 16000
}
export function deviceName(agent: string) {
  return /Infuse/i.test(agent)
    ? 'Infuse'
    : /VLC/i.test(agent)
      ? 'VLC'
      : /VidHub/i.test(agent)
        ? 'VidHub'
        : /Android/i.test(agent)
          ? 'Android'
          : /iPhone/i.test(agent)
            ? 'iPhone'
            : /iPad/i.test(agent)
              ? 'iPad'
              : /Windows/i.test(agent)
                ? 'Windows'
                : /Macintosh/i.test(agent)
                  ? 'macOS'
                  : '播放器'
}
export function session(
  id: string,
  data: Partial<{
    ip: string
    device: string
    name: string
    line: string
    mode: string
    state: string
    height: number
    buffer: number
  }>,
  end = false,
) {
  if (end) return sessions.delete(id)
  const last = sessions.get(id)
  if (!last && !data.ip) return false
  const next = {
    ip: '',
    device: '',
    name: '',
    line: '',
    mode: '',
    state: '',
    height: 0,
    buffer: 0,
    ...last,
    ...data,
    at: Date.now(),
  }
  sessions.set(id, next)
  if (sessions.size > 200) sessions.delete(sessions.keys().next().value!)
  if (next.state !== '已暂停') prioritize()
  return true
}
export function trackStream(ip: string, device: string, mode: string, name: string, line: string) {
  const key = ip + ' ' + device
  streams.set(key, { ip, device, mode, name, line, state: '传输中', height: 0, buffer: 0, at: Date.now() })
  if (streams.size > 200) streams.delete(streams.keys().next().value!)
}
export function runtimeLogs() {
  return events.slice()
}
function flush() {
  if (!store || !pending.size) return
  store.exec('BEGIN')
  try {
    const stmt = store.prepare('INSERT OR REPLACE INTO health VALUES(?,?,?)')
    for (const key of pending) {
      const h = health.get(key)
      if (h) stmt.run(key, h.updated, JSON.stringify(h))
    }
    store.exec('COMMIT')
    pending.clear()
  } catch (e) {
    store.exec('ROLLBACK')
    throw e
  }
}
function sample() {
  const now = Date.now(),
    t = performance.now(),
    dt = Math.max(1, t - last)
  const used = process.cpuUsage()
  cpuPercent = Math.round((used.user + used.system - cpu.user - cpu.system) / dt) / 10
  cpu = used
  last = t
  const tick = { ...counters(), at: now }
  for (const k of Object.keys(totals) as Metric[])
    tick[k] = Math.round(((totals[k] - previous[k]) * 1000) / dt)
  previous = { ...totals }
  samples.push(tick)
  if (samples.length > 90) samples.shift()
  if (now % 5000 < 1200) {
    lag = Math.max(0, Math.round(delays.percentile(95) / 1e6) - 25)
    delays.reset()
  }
  for (const [key, v] of sessions) if (now - v.at >= sessionTimeout) sessions.delete(key)
  for (const [key, v] of streams) if (v.at < now - 30000) streams.delete(key)
  try {
    flush()
  } catch {
    logEvent('系统', '线路统计暂时无法写入')
  }
}

export function installRuntime(app: Express, onPressure: (level: number) => void) {
  store = new DatabaseSync('data/quality.db')
  store.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS health(key TEXT PRIMARY KEY,updated INTEGER,json TEXT)`)
  store.prepare('DELETE FROM health WHERE updated<?').run(Date.now() - 30 * 86400000)
  for (const row of store.prepare('SELECT * FROM health ORDER BY updated DESC LIMIT 4000').all().reverse()) {
    try {
      health.set(String(row.key), { ...emptyHealth(), ...JSON.parse(String(row.json)) })
    } catch {}
  }
  delays.enable()
  timer = setInterval(() => {
    sample()
    onPressure(pressure())
  }, 1000).unref()
  app.use((req, res, next) => {
    const base = req.socket.bytesWritten
    const media = /^\/(?:emby\/)?(?:media|live|videos)\//i.test(req.path) && req.method === 'GET'
    if (media) {
      prioritize()
      mediaClients++
    }
    res.once('close', () => {
      bytes('out', req.socket.bytesWritten - base)
      if (media) mediaClients--
    })
    next()
  })
}
export function closeRuntime() {
  clearInterval(timer)
  delays.disable()
  flush()
  store?.close()
  store = undefined
}
export async function runtimeSnapshot() {
  const disk = await statfs('data').catch(() => undefined)
  const devices = [...sessions.values()]
  for (const d of streams.values())
    if (!devices.some((v) => v.ip === d.ip && v.device === d.device)) devices.push(d)
  const memory = process.memoryUsage()
  return {
    uptime: Math.floor(process.uptime()),
    cpuPercent,
    cores: cpus().length,
    ram: memory.rss,
    heap: memory.heapUsed,
    freeRam: freemem(),
    totalRam: totalmem(),
    lag,
    disk: disk && { free: disk.bavail * disk.bsize, total: disk.blocks * disk.bsize },
    totals,
    samples,
    devices,
    pressure: pressure(),
    events: events.slice(0, 20),
    sync: Object.fromEntries(syncState),
  }
}
