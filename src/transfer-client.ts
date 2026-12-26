import type { Queue } from './shared/downloads'
import { ref } from 'vue'

export const local = ref(false)
if (['localhost', '127.0.0.1', 'tvhub.home'].includes(location.hostname)) {
  // The domain is shared by the server and LAN viewers. Only the server can tell them apart.
  void fetch('/api/status')
    .then((response) => response.ok && response.json())
    .then((status) => {
      local.value = status?.local === true
    })
    .catch(() => {
      local.value = false
    })
}

export function size(n: number) {
  if (!Number.isFinite(n) || n <= 0) return '0 KB'
  if (n < 1024) return Math.floor(n) + ' B'
  if (n < 1024 ** 2) return Math.round(n / 1024) + ' KB'
  if (n < 1024 ** 3) return (n / 1024 ** 2).toFixed(1) + ' MB'
  return (n / 1024 ** 3).toFixed(2) + ' GB'
}
export function duration(seconds: number) {
  const n = Math.ceil(seconds)
  if (!Number.isFinite(n) || n < 1) return '不足 1 秒'
  if (n < 60) return n + ' 秒'
  if (n < 3600) return Math.floor(n / 60) + ' 分钟' + (n % 60 ? ' ' + (n % 60) + ' 秒' : '')
  return Math.floor(n / 3600) + ' 小时 ' + Math.floor((n % 3600) / 60) + ' 分钟'
}
export async function transfers(body?: object, signal?: AbortSignal): Promise<Queue> {
  const r = await fetch('/api/downloads', {
    signal,
    ...(body
      ? {
          method: 'POST',
          headers: { 'X-TVHub': '1', 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
      : {}),
  })
  const data = await r.json()
  if (!r.ok) throw Error(data.error || '暂时无法读取下载队列')
  return data
}
export function sparkline(values: number[], width = 200, height = 42) {
  const max = Math.max(1, ...values)
  return values
    .map(
      (n, i) =>
        Math.round((width * i) / Math.max(1, values.length - 1)) +
        ',' +
        (height - ((height - 2) * n) / max - 1).toFixed(1),
    )
    .join(' ')
}
