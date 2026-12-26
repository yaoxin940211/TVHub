import type { Snapshot } from './monitor'
import { size, duration } from './transfer-client'

export function percent(n: number, d: number) {
  return d ? ((100 * n) / d).toFixed(1) + '%' : '—'
}
export function monitorRates(data?: Snapshot) {
  const items = data?.samples || []
  const values = items.map((s) => [s.live + s.vod, s.download, s.sync + s.check + s.poster, s.out])
  const peak = Math.max(1, ...values.flat())
  return ['播放拉流', '下载', '采集与检测', '发送至设备'].map((label, i) => ({
    label,
    speed: values.at(-1)?.[i] || 0,
    color: ['#33e3b2', '#80adff', '#ffbf72', '#bf93fc'][i],
    points: values
      .map(
        (row, k) =>
          (((90 - values.length + k) * 1000) / 89).toFixed(1) +
          ',' +
          (118 - (row[i] * 114) / peak).toFixed(1),
      )
      .join(' '),
  }))
}
export function monitorCards(d?: Snapshot) {
  if (!d) return []
  const c = d.cache
  return [
    ['播放设备', d.devices.length + ' 台', ['当前空闲', '播放优先', '缓冲保护'][d.pressure]],
    ['进程 CPU', d.cpuPercent + '%', d.cores + ' 个逻辑核心 · 1 核为 100%'],
    ['进程内存', size(d.ram), '系统可用 ' + size(d.freeRam)],
    ['数据盘可用', d.disk ? size(d.disk.free) : '未知', '总容量 ' + size(d.disk?.total || 0)],
    ['缓存命中', percent(c.hits, c.hits + c.misses), c.hits + ' 次命中 · ' + c.misses + ' 次未命中'],
    ['节省拉流', size(d.totals.cache + d.totals.merged), '合并请求 ' + size(d.totals.merged)],
    [
      '下载任务',
      d.downloads.jobs + ' 个进行中',
      d.downloads.queued + ' 个等待 · ' + d.downloads.failed + ' 个失败',
    ],
    ['事件循环 P95', d.lag + ' ms', '已运行 ' + duration(d.uptime)],
  ]
}
