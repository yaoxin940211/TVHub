import { pressure } from './runtime.ts'

export type TransferSettings = {
  playbackFirst: boolean
  limitKB: number
  night: boolean
  startHour: number
  endHour: number
  parallel: number
}
export const defaults: TransferSettings = {
  playbackFirst: false,
  limitKB: 0,
  night: false,
  startHour: 0,
  endHour: 7,
  parallel: 2,
}
export function settingsFor(input: unknown): TransferSettings {
  const value = input as TransferSettings
  if (
    !value ||
    typeof value.playbackFirst !== 'boolean' ||
    typeof value.night !== 'boolean' ||
    ![value.startHour, value.endHour].every((h) => Number.isInteger(h) && h >= 0 && h < 24) ||
    (value.night && value.startHour === value.endHour) ||
    ![1, 2, 3, 4].includes(value.parallel)
  )
    throw Error('请检查下载时段和并行任务数')
  return {
    playbackFirst: value.playbackFirst,
    limitKB: speedLimit(value.limitKB),
    night: value.night,
    startHour: value.startHour,
    endHour: value.endHour,
    parallel: value.parallel,
  }
}
export function speedLimit(n: unknown) {
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 1048576)
    throw Error('限速应为 0 至 1048576 KB/s')
  return n
}
export function allowedTime(s: TransferSettings, hour = new Date().getHours()) {
  return (
    !s.night ||
    (s.startHour < s.endHour
      ? hour >= s.startHour && hour < s.endHour
      : hour >= s.startHour || hour < s.endHour)
  )
}

type Host = { active: number; limit: number; until: number; wins: number; used: number }
type Gate = { job: string; host: Host; signal: AbortSignal; open: () => void; cancel: () => void }
type Ticket = {
  job: string
  remaining: number
  signal: AbortSignal
  resolve: () => void
  reject: (reason: unknown) => void
}

// A shared queue protects the uplink even when two jobs use the same CDN.
// Piece admission controls new requests. Byte pacing also applies to reads
// already in progress (including a single, unsegmented MP4).
export class Bandwidth {
  settings = { ...defaults }
  private jobs = new Map<string, number>()
  private runningByJob = new Map<string, number>()
  private hosts = new Map<string, Host>()
  private active = 0
  private gates = new Set<Gate>()
  private tickets = new Set<Ticket>()
  private last = performance.now()
  private timer: NodeJS.Timeout | undefined
  constructor(
    private readonly readPressure: () => number = pressure,
    private readonly ceiling = 48,
  ) {}
  private get stalling() {
    return this.settings.playbackFirst && this.readPressure() === 2
  }
  get concurrent() {
    if (this.stalling) return 1
    return Math.min(this.ceiling, Math.max(1, Math.ceil((this.settings.limitKB || Infinity) / 256)))
  }
  get rate() {
    return Math.min(this.settings.limitKB || Infinity, this.stalling ? 384 : Infinity)
  }
  status() {
    const rate = this.rate
    return {
      active: this.active,
      waiting: this.gates.size,
      rateKB: Number.isFinite(rate) ? rate : 0,
      autoLimited: rate < (this.settings.limitKB || Infinity),
      capacity: this.concurrent,
    }
  }
  setJob(id: string, kb: number) {
    if (kb > 0) this.jobs.set(id, kb)
    else this.jobs.delete(id)
  }
  private schedule() {
    if (this.timer) return
    this.timer = setTimeout(
      () => {
        this.timer = undefined
        this.pump()
      },
      this.tickets.size ? 25 : 100,
    )
  }
  private pump() {
    const now = Date.now()
    const cap = this.concurrent
    for (const gate of this.gates) {
      if (this.active >= cap) break
      if (gate.host.active >= gate.host.limit || gate.host.until > now) continue
      const current = this.runningByJob.get(gate.job) || 0
      const limit = this.jobs.get(gate.job)
      if (limit && current >= Math.max(1, Math.ceil(limit / 256))) continue
      this.runningByJob.set(gate.job, current + 1)
      this.gates.delete(gate)
      gate.signal.removeEventListener('abort', gate.cancel)
      this.active++
      gate.host.active++
      gate.open()
    }
    const t = performance.now()
    const dt = (Math.min(120, t - this.last) * 1024) / 1000
    this.last = t
    if (this.tickets.size) {
      const counts = new Map<string, number>()
      for (const item of this.tickets) counts.set(item.job, (counts.get(item.job) || 0) + 1)
      const share = this.rate === Infinity ? Infinity : (this.rate * dt) / this.tickets.size
      for (const item of this.tickets) {
        const per = this.jobs.get(item.job)
        item.remaining -= Math.min(share, per ? (per * dt) / counts.get(item.job)! : Infinity)
        if (item.signal.aborted) {
          this.tickets.delete(item)
          item.reject(item.signal.reason)
        } else if (item.remaining <= 0 || (!per && this.rate === Infinity)) {
          this.tickets.delete(item)
          item.resolve()
        }
      }
    }
    if (this.tickets.size || this.gates.size) this.schedule()
  }
  async pace(job: string, bytes: number, signal: AbortSignal) {
    signal.throwIfAborted()
    if (!this.jobs.has(job) && this.rate === Infinity) return
    if (!this.tickets.size) this.last = performance.now()
    return new Promise<void>((resolve, reject) => {
      this.tickets.add({ job, remaining: bytes, signal, resolve, reject })
      this.schedule()
    })
  }
  async run<T>(url: string, signal: AbortSignal, transfer: () => Promise<T>, job = '') {
    signal.throwIfAborted()
    const key = new URL(url).hostname
    if (this.hosts.size >= 256)
      for (const [name, value] of this.hosts)
        if (!value.active && value.used < Date.now() - 600000) this.hosts.delete(name)
    const host = this.hosts.get(key) ?? {
      active: 0,
      limit: Math.min(24, this.ceiling),
      until: 0,
      wins: 0,
      used: 0,
    }
    this.hosts.set(key, host)
    host.used = Date.now()
    await new Promise<void>((resolve, reject) => {
      const gate: Gate = {
        job,
        host,
        signal,
        open: resolve,
        cancel: () => {
          this.gates.delete(gate)
          reject(signal.reason)
        },
      }
      signal.addEventListener('abort', gate.cancel, { once: true })
      this.gates.add(gate)
      this.pump()
    })
    try {
      signal.throwIfAborted()
      const result = await transfer()
      if (Date.now() >= host.until && ++host.wins >= host.limit) {
        host.wins = 0
        host.limit = Math.min(this.ceiling, host.limit + 1)
      }
      return result
    } catch (e) {
      if (/HTTP (429|503)\b/.test(String(e)) && Date.now() >= host.until) {
        host.limit = Math.max(1, Math.floor(host.limit / 2))
        host.until = Date.now() + 4000
        host.wins = 0
      }
      throw e
    } finally {
      this.active--
      host.active--
      const count = (this.runningByJob.get(job) || 1) - 1
      if (!count) this.runningByJob.delete(job)
      else this.runningByJob.set(job, count)
      this.pump()
    }
  }
}
export const bandwidth = new Bandwidth()
