export type Source = {
  id: number
  title: string
  kind: string
  address: string
  updated: number
  enabled: number
  count: number
  pages: number | null
  done: number
  archived: number
  changing?: string
  processed?: number
  finished: number | null
  error: string
}
export type UpdateStatus = {
  current: string
  automatic: boolean
  portable: boolean
  latest: string
  available: boolean
  checkedAt: number
  failed: boolean
}

export type Store = {
  id: number
  title: string
  address: string
  updated: number
  enabled: number
  added: number
  vod: number
  live: number
  message: string
  scanning: boolean
  sources: number[]
}

export type AdminOverview = {
  stores: Store[]
  sources: Source[]
  local: boolean
  port: number
  lan: string[]
  guides: { source: number; address: string }[]
  viewers: { id: string; name: string }[]
  cache: { limitGB: number; bytes: number; warning: string }
  showAdult: boolean
  phoneRetentionHours: number
  updates: UpdateStatus
  vod: { titles: number; multiple: number; indexed: boolean }
}
