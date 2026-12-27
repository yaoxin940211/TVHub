export type PhoneDownload = {
  token: string
  name: string
  mode: 'saved' | 'direct' | 'merge'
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
}

export const phoneLimit = 16
