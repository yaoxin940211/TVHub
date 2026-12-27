import type { Express } from 'express'
import { execFile } from 'node:child_process'
import { ffmpeg, ffprobe } from './ffmpeg.ts'
import { promisify } from 'node:util'
import { catalog, db, status } from './library.ts'
import { readCatalog } from './catalog.ts'
import type { installDownloads } from './downloads.ts'
import type { VideoCache } from './video-cache.ts'
import { runtimeSnapshot, redact, history, logEvent } from './runtime.ts'
import { measure } from './measure.ts'
import { withMedia } from './egress.ts'
import { reason } from './network.ts'
import type { Health } from './quality.ts'
import type { Route } from './vod.ts'

function coverage() {
  const channels = new Map<string, { ok: number; guide: boolean }>()
  const sources: Record<number, { checked: number; ok: number; lines: number }> = {}
  let isolated = 0,
    ultra = 0,
    hdr = 0,
    hevc = 0
  const failures: Record<string, number> = Object.create(null)
  for (const line of catalog()) {
    const channel = channels.get(line.name) || { ok: 0, guide: false }
    const source = (sources[line.sourceId] ??= { checked: 0, ok: 0, lines: 0 })
    source.lines++
    if (line.checked) source.checked++
    if (line.program) channel.guide = true
    if (line.isolated) isolated++
    if (line.height && !line.error) {
      source.ok++
      channel.ok++
      if (line.height >= 2160) ultra++
      if (line.hdr) hdr++
      if (line.codec === 'hevc') hevc++
    } else if (line.error) {
      const message = reasonGroup(line.error)
      failures[message] = (failures[message] || 0) + 1
    }
    channels.set(line.name, channel)
  }
  const all = [...channels.values()]
  const problems = Object.entries(failures)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
  return {
    sources,
    problems,
    isolated,
    ultra,
    hdr,
    hevc,
    total: all.length,
    available: all.filter((c) => c.ok).length,
    single: all.filter((c) => c.ok === 1).length,
    guide: all.filter((c) => c.guide).length,
  }
}
export function reasonGroup(message: string) {
  if (/超时|timeout|timed out|ETIMEDOUT/i.test(message)) return '连接超时'
  if (/HTTP \d{3}/.test(message)) return message.match(/HTTP \d{3}/)![0]
  if (/无公网地址|dns|eai_again|enotfound/i.test(message)) return '地址解析失败'
  if (/过期|停止更新|未推进|已结束|不再更新/.test(message)) return '直播停止更新'
  if (/ffprobe|ffmpeg|解码|视频帧/i.test(message)) return '视频解码'
  if (/清单|分片|HLS/.test(message)) return '清单或分片'
  return '其他错误'
}
function ttl<T>(load: () => Promise<T>, period: number) {
  let pending: Promise<T> | undefined,
    until = 0
  return () => {
    if (!pending || Date.now() > until) {
      until = Date.now() + period
      pending = load().catch((e) => {
        pending = undefined
        throw e
      })
    }
    return pending
  }
}
function combine(samples: Health[]) {
  const ready = samples.filter((s) => s.firstMs)
  const firstMs = ready.length ? Math.round(ready.reduce((sum, s) => sum + s.firstMs, 0) / ready.length) : 0
  const sum = (key: keyof Health) => samples.reduce((n, s) => n + s[key], 0)
  return {
    plays: sum('plays'),
    failures: sum('failures'),
    interruptions: sum('interruptions'),
    switches: sum('switches'),
    stalls: sum('stalls'),
    firstMs,
  }
}
async function binary(name: string) {
  try {
    const { stdout } = await promisify(execFile)(name, ['-version'], { windowsHide: true, timeout: 4000 })
    return stdout.split(/\s+/).slice(0, 3).join(' ')
  } catch {
    return ''
  }
}
async function diagnostic() {
  const [merge, probe] = await Promise.all([binary(ffmpeg), binary(ffprobe)])
  const t = performance.now()
  const { pending, indexed } = await readCatalog(db, 'stats', null)
  const elapsed = Math.round(performance.now() - t)
  const failed = Number(db.prepare("SELECT count(*) n FROM sources WHERE enabled=1 AND error<>''").get()?.n)
  const { disk, lag } = await runtimeSnapshot()
  const checks = [
    { name: '片库读取', ok: elapsed < 1000, detail: elapsed + ' ms' },
    {
      name: '全文索引',
      ok: indexed,
      detail: indexed ? (pending ? '正在更新，还剩 ' + pending + ' 条' : '已就绪') : '正在使用普通检索',
    },
    { name: '来源同步', ok: !failed, detail: failed ? failed + ' 个来源有错误' : '无已知错误' },
    { name: '服务响应', ok: lag < 100, detail: '事件循环延迟 P95 为 ' + lag + ' ms' },
    {
      name: '数据盘可用空间',
      ok: !!disk && disk.free > 512 * 1024 * 1024,
      detail: disk ? (disk.free / 1024 ** 3).toFixed(1) + ' GB' : '读取失败',
    },
    { name: '分片合并', ok: !!merge, detail: merge || '找不到 FFmpeg' },
    { name: '视频校验', ok: !!probe, detail: probe || '找不到 FFprobe' },
  ]
  logEvent('诊断', '运行自检，' + checks.filter((c) => c.ok).length + ' / ' + checks.length + ' 项通过')
  return checks
}
function testUrl(id: number) {
  const s = db.prepare('SELECT kind,title FROM sources WHERE enabled=1 AND id=?').get(id)
  if (!s || s.kind === 'epg') return
  if (s.kind === 'vod') {
    const row = db.prepare('SELECT routes,name FROM vod WHERE source=? LIMIT 1').get(id)
    const url = row && (JSON.parse(String(row.routes)) as Route[])[0]?.episodes[0]?.url
    if (url) return { url, live: false, name: String(row.name), line: String(s.title) }
  } else {
    const row = db
      .prepare(
        "SELECT s.url,e.name FROM live_streams s JOIN entries e ON s.id=e.stream WHERE e.source=? ORDER BY s.error='' DESC,s.checked DESC LIMIT 1",
      )
      .get(id)
    if (row) return { url: String(row.url), live: true, name: String(row.name), line: String(s.title) }
  }
}
export function installMonitor(
  app: Express,
  cache: VideoCache,
  downloads: ReturnType<typeof installDownloads>,
) {
  const live = ttl(async () => coverage(), 15000)
  const quality = ttl(() => readCatalog(db, 'quality', null), 300000)
  const stats = ttl(() => readCatalog(db, 'stats', null), 30000)
  const test = ttl(diagnostic, 6000)
  const healthBySource = () => {
    const details = new Map<number, Health[]>()
    const vod: Health[] = [],
      tv: Health[] = []
    for (const { id } of db.prepare("SELECT id FROM sources WHERE enabled=1 AND kind='vod'").all()) {
      const h = history('v' + id)
      if (h) {
        vod.push(h)
        details.set(Number(id), [h])
      }
    }
    for (const row of db
      .prepare(
        'SELECT stream,min(source) source FROM entries JOIN sources o ON o.id=source WHERE o.enabled=1 GROUP BY stream',
      )
      .all()) {
      const h = history('l' + row.stream)
      if (!h) continue
      tv.push(h)
      const id = Number(row.source)
      if (!details.has(id)) details.set(id, [])
      details.get(id)!.push(h)
    }
    return {
      vod: combine(vod),
      tv: combine(tv),
      sources: Object.fromEntries([...details].map(([k, v]) => [k, combine(v)])),
    }
  }
  async function snapshot() {
    const [runtime, channels, samples, index] = await Promise.all([
      runtimeSnapshot(),
      live(),
      quality(),
      stats(),
      cache.ready,
    ])
    const sources = db
      .prepare('SELECT id,title,kind,count,error,updated FROM sources WHERE enabled=1 ORDER BY id')
      .all()
      .map((s) => ({
        id: Number(s.id),
        title: redact(String(s.title)),
        kind: String(s.kind),
        count: Number(s.count),
        updated: Number(s.updated),
        error: redact(String(s.error || '')),
      }))
    return {
      ...runtime,
      sources,
      channels,
      index,
      quality: samples,
      playback: healthBySource(),
      tasks: status(),
      cache: { ...cache.status(), ...cache.metrics() },
      downloads: downloads.summary(),
    }
  }
  app.get('/api/admin/runtime', async (_req, res) => {
    try {
      res.json(await snapshot())
    } catch (e) {
      res.status(500).json({ error: redact(reason(e)) })
    }
  })
  app.post('/api/admin/diagnose', async (_req, res) => {
    try {
      res.json(await test())
    } catch (e) {
      res.status(500).json({ error: redact(reason(e)) })
    }
  })
  let testing = false
  app.post('/api/admin/test-source', async (req, res) => {
    if (testing) return res.status(429).json({ error: '另一条线路正在测速' })
    const item = testUrl(Number(req.body?.id))
    if (!item) return res.status(404).json({ error: '来源暂无可检测的线路' })
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    testing = true
    try {
      const result = await withMedia({ kind: '测速', name: item.name, line: item.line }, () =>
        measure(item.url, AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]), {
          cache,
          live: item.live,
          deep: true,
          force: true,
        }),
      )
      if (result.error) result.error = redact(result.error)
      res.json(result)
    } catch (e) {
      res.status(400).json({ error: redact(reason(e)) })
    } finally {
      testing = false
    }
  })
  return snapshot
}
export type Snapshot = Awaited<ReturnType<ReturnType<typeof installMonitor>>>
export type Checks = Awaited<ReturnType<typeof diagnostic>>
