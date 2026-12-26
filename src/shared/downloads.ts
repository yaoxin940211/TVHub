export type TransferSettings = {
  playbackFirst: boolean
  limitKB: number
  night: boolean
  startHour: number
  endHour: number
  parallel: number
}
export type State = 'queued' | 'downloading' | 'merging' | 'paused' | 'failed' | 'done' | 'waiting'
export type Job = {
  id: string
  title: string
  state: State
  film: string
  path: string
  episode: string
  category: string
  file: string
  done: number
  total: number
  bytes: number
  size?: number
  speed: number
  retryAt: number
  error: string
  limitKB: number
  verified?: { height: number; codec: string; audio: boolean; duration: number }
}
export type Config = TransferSettings & { root: string; folder: string }
export type Queue = {
  directory: string
  roots: string[]
  settings?: Config
  scheduled: boolean
  follows?: { name: string; film: string }[]
  jobs: Job[]
  stats?: {
    queued: number
    failed: number
    active: number
    waiting: number
    rateKB: number
    autoLimited?: boolean
    speed: number
    jobs: number
    capacity: number
  }
}
