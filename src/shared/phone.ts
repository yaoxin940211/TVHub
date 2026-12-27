export type PhoneDownload = {
  token: string
  name: string
  mode: 'saved' | 'direct' | 'merge' | 'mp4'
  state: 'queued' | 'preparing' | 'merging' | 'ready' | 'failed'
  done: number
  total: number
  bytes: number
  error?: string
}

export type PhoneEntry = PhoneDownload & {
  film: string
  part: string
  title: string
  line: string
  waitingForSpace?: boolean
  transferring?: boolean
  minutesLeft?: number
  retentionHours?: number
}

export function isPhonePlayback(path: unknown) {
  return typeof path === 'string' && /^\/media\/v\d+-\d+-\d+\.p[a-f0-9]{24}\.mp4$/.test(path)
}
export function localPriority(path?: string) {
  return !path ? 0 : isPhonePlayback(path) ? 1 : 2
}

export const phoneLimit = 16
export const defaultPhoneHours = 48
export const maxPhoneHours = 720
export function validPhoneHours(hours: unknown): hours is number {
  return typeof hours === 'number' && Number.isInteger(hours) && hours >= 1 && hours <= maxPhoneHours
}
