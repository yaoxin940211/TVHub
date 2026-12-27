export type RuleMode = 'auto' | 'hide' | 'show'
export type CatalogRule =
  | { kind: 'source'; source: number; mode: RuleMode }
  | { kind: 'film'; film: string; mode: RuleMode }
  | { kind: 'keywords'; words: string[] }

export type RuleSettings = {
  sources: { source: number; mode: RuleMode }[]
  words: string[]
}
export type RuleFilm = {
  film: string
  name: string
  year: string
  category: string
  reasons: { source: string; reason: string }[]
  visible: boolean
  mode: RuleMode
}
export type RuleSearch = { q: string; page: number }
export type RulePage = { items: RuleFilm[]; more: boolean }
export const maxWords = 50
export const maxWordLength = 40
export const pageSize = 20
export function cleanWords(words: string[]) {
  return [
    ...new Set(words.map((word) => word.trim().replace(/[A-Z]/g, (c) => c.toLowerCase())).filter(Boolean)),
  ]
}
