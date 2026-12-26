export type PhoneDownload = {
  token: string
  name: string
  mode: 'saved' | 'direct' | 'merge'
  state: 'preparing' | 'merging' | 'ready' | 'failed'
  done: number
  total: number
  bytes: number
  error?: string
}
