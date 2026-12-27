export const routes = { primary: '直连', fallback: '代理', default: '默认出口' }
export type Exit = keyof typeof routes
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
