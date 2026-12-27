export const routes = { primary: '直连', fallback: '代理', default: '默认出口' }
export type Exit = keyof typeof routes
export type MediaExit = Exclude<Exit, 'default'>
export const categories = {
  direct: '直连可用',
  proxy: '代理可用',
  both: '双出口可用',
  primary: '必须直连',
  fallback: '必须代理',
  unknown: '待确认',
}
export type Category = keyof typeof categories
export const sourceFilters = {
  direct: categories.direct,
  proxy: categories.proxy,
  both: categories.both,
  restricted: '地区限制',
  unknown: categories.unknown,
}
export function categoryCount(counts: Record<Category, number>, key: Category | 'restricted') {
  return key === 'restricted' ? counts.primary + counts.fallback : counts[key]
}
export type EvidenceRow = {
  host: string
  name: string
  line: string
  category: Category
  direct: number
  proxy: number
  denyDirect: number
  denyProxy: number
  updated: number
  preferred?: MediaExit
}
export type EvidencePage = {
  rows: EvidenceRow[]
  counts: Record<Category, number>
  total: number
  pageSize: number
}
export const activities = ['点播', '直播', '电脑下载', '手机下载', '测速', '线路检测'] as const
export type Subject = { kind: (typeof activities)[number]; name: string; line: string }
export type ExitRow = Subject & {
  id: string
  route: Exit
  reason: string
  error: string
  start: number
  updated: number
  requests: number
  bytes: number
  port: number
}
export type ExitPage = {
  rows: ExitRow[]
  total: number
  traffic: Record<Exit, number>
  requests: Record<Exit, number>
  ranges?: string[]
  pageSize: number
}
