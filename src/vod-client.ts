import type { RecordItem } from './shared/vod'
export type { Film, Source, Part, Detail, RecordItem } from './shared/vod'
import { ref } from 'vue'
export const viewer = ref<{ id: string; name: string }>()
let synced: Record<string, RecordItem> = {}
export async function loadViewer(film?: string | null) {
  const r = await fetch('/api/viewer/history' + (film ? '?film=' + encodeURIComponent(film) : ''))
  if (r.status === 401) {
    viewer.value = undefined
    return
  }
  if (!r.ok) throw Error('观看记录加载失败')
  const data = await r.json()
  viewer.value = data.user
  synced = data.history
}
export const syncWarning = ref('')
export function saveRemote(film: string, item: RecordItem, finished: boolean) {
  if (!viewer.value) return
  synced[film] = item
  void fetch('/api/viewer/progress', {
    method: 'POST',
    keepalive: true,
    headers: { 'Content-Type': 'application/json', 'X-TVHub': '1' },
    body: JSON.stringify({ ...item, film, viewer: viewer.value.id, finished }),
  })
    .then((r) => {
      syncWarning.value = r.ok ? '' : '进度未同步，请重新登录观看账号'
    })
    .catch(() => {
      syncWarning.value = '网络异常，进度未同步'
    })
}
export function read<T>(name: string, initial: T): T {
  try {
    return JSON.parse(localStorage.getItem('tvhub.vod.' + name) || 'null') ?? initial
  } catch {
    return initial
  }
}
export function save(key: string, value: unknown) {
  try {
    localStorage.setItem('tvhub.vod.' + key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}
export function historyList() {
  if (viewer.value) return synced
  return read<Record<string, RecordItem>>('history', {})
}
export async function deleteHistory(film: string) {
  if (!viewer.value) {
    const list = historyList()
    delete list[film]
    if (!save('history', list)) throw Error('无法保存本机观看记录，请检查浏览器存储权限')
    return list
  }
  const response = await fetch('/api/viewer/history/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-TVHub': '1' },
    body: JSON.stringify({ viewer: viewer.value.id, film }),
  })
  if (response.status === 401 || response.status === 400) throw Error('请刷新页面后确认观看账号')
  if (!response.ok) throw Error('删除观看记录失败，请稍后重试')
  synced = (await response.json()).history
  return synced
}
export function position(seconds: number) {
  const n = Math.floor(seconds)
  return (
    (n >= 3600 ? Math.floor(n / 3600) + ':' : '') +
    String(Math.floor(n / 60) % 60).padStart(2, '0') +
    ':' +
    String(n % 60).padStart(2, '0')
  )
}
export async function request<T>(path: string, signal?: AbortSignal): Promise<T> {
  const r = await fetch(path, { signal })
  if (!r.ok) throw Error((await r.json()).error || '暂时无法读取片库')
  return r.json()
}
