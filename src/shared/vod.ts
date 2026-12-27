import type { Version, Health } from './playback.ts'

export type Film = {
  film: string
  name: string
  area: string
  year: string
  category: string
  genre: string
  remark: string
  sources: number
}
export type Part = {
  key: string
  label: string
  path: string
  version?: Version
  local?: string
  cached?: number
  pinned?: boolean
}
export type Source = {
  id: string
  name: string
  episodes: Part[]
  provider?: number
  health?: Health
  version?: Version
  issues?: { missing: number[]; duplicates: number; unsorted: boolean }
}
export type Detail = Omit<Film, 'remark' | 'sources'> & {
  actors: string
  director: string
  synopsis: string
  routes: Source[]
}
export type RecordItem = {
  route: string
  episode: string
  label: string
  time: number
  duration: number
  at: number
}

export const adultTabName = '里番'
export type VodPageResult = {
  adultTab: boolean
  items: Film[]
  total: number
  pages: number
  syncing: boolean
  feature?: Film
  featuredMovies?: Film[]
  years: string[]
  areas: string[]
}
