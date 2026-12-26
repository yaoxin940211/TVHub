import { rank, type Health } from './quality'
import { computed, ref } from 'vue'
export interface Program {
  title: string
  start: number
  end: number
}
export interface Line {
  id: number
  name: string
  category: string
  source: string
  program?: Program
  checked: number
  codec: string
  width: number
  height: number
  error: string
  elapsed: number
  attempts: number
  failures?: number
  health?: Health
  hdr?: boolean
  isolated?: boolean
  recheckAt?: number
  logo?: string
  successes: number
}
export interface Channel {
  name: string
  category: string
  program?: Program
  lines: Line[]
}
export const state = ref<{ rows: Line[]; pending: number; updating: number[]; running: number[] }>({
  rows: [],
  pending: 0,
  updating: [],
  running: [],
})
export const now = ref(Date.now())
export const offline = ref(false)
export async function refresh() {
  try {
    const r = await fetch('/api/channels', { signal: AbortSignal.timeout(8000) })
    state.value = await r.json()
    offline.value = false
  } catch {
    offline.value = true
  }
}
export function time(date: number) {
  const d = new Date(date)
  return [d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':')
}
export const good = (line: Line) => !!line.height && !line.error
export const available = (c: Channel) => c.lines.some(good)
const hevc = window.MediaSource?.isTypeSupported('video/mp4; codecs="hvc1.1.6.L120.B0"')
const score = (x: Line) => rank(x, 'balanced', !!hevc) + (good(x) ? 200 : x.checked ? -10 : 0)
export const channels = computed(() => {
  const groups = new Map<string, Channel>()
  for (const row of state.value.rows) {
    if (!groups.has(row.name))
      groups.set(row.name, { name: row.name, category: row.category, program: row.program, lines: [] })
    groups.get(row.name)!.lines.push(row)
  }
  for (const c of groups.values()) c.lines.sort((a, b) => score(b) - score(a))
  return [...groups.values()]
})
export const labels: Record<string, string> = {
  '1': '综合',
  '2': '财经',
  '3': '综艺',
  '4': '中文国际',
  '5': '体育',
  '5+': '体育赛事',
  '6': '电影',
  '7': '国防军事',
  '8': '电视剧',
  '9': '纪录',
  '10': '科教',
  '11': '戏曲',
  '12': '社会与法',
  '13': '新闻',
  '14': '少儿',
  '15': '音乐',
  '16': '奥林匹克',
  '17': '农业农村',
}
export function full(name: string) {
  const label = name.startsWith('CCTV-') && labels[name.slice(5)]
  return label ? name + ' ' + label : name
}
export function logo(name: string) {
  const id = name.replace('CCTV-', 'CCTV')
  return /^CCTV(?:[1-9]|1[0-7]|5\+)$/.test(id) ||
    /^(浙江|北京|湖南|江苏|东方|广东|深圳|重庆|山东|安徽|江西|湖北|云南|河南|辽宁|内蒙古|四川|天津|山西|东南|黑龙江)卫视$/.test(
      id,
    )
    ? '/assets/' + id + '.png'
    : ''
}
