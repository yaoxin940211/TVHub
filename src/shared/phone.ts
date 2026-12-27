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

export const phoneLimit = 16
export const defaultPhoneHours = 48
export const maxPhoneHours = 720
export function validPhoneHours(hours: unknown): hours is number {
  return typeof hours === 'number' && Number.isInteger(hours) && hours >= 1 && hours <= maxPhoneHours
}
