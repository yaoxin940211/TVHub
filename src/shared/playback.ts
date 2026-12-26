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
export type Version = { audio?: string; edition?: string; kind?: string; resolution?: string; hdr?: boolean }
export type Outcome = 'playing' | 'failure' | 'interruption' | 'stall' | 'switch'
export type PlaybackEvent = {
  kind: Outcome | 'tick' | 'pause' | 'stop'
  path: string
  id: string
  first?: number
  buffer: number
  height: number
}
