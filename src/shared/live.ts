import type { Health } from './playback.ts'
export interface Program {
  title: string
  start: number
  end: number
}
export interface Line {
  id: number
  name: string
  category: string
  source: string
  sourceId: number
  program?: Program
  checked: number
  codec: string | null
  width: number | null
  height: number | null
  error: string
  elapsed: number | null
  attempts: number
  failures?: number
  health?: Health
  hdr?: number
  isolated?: boolean
  recheckAt?: number
  logo?: string
  successes: number
}
export interface Channel {
  name: string
  category: string
  program?: Program
  lines: Line[]
}
export type ChannelList = {
  rows: Line[]
  pending: number
  updating: number[]
  running: number[]
  local?: boolean
}
