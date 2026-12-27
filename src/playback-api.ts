import express, { type Express } from 'express'
import type { VideoCache } from './video-cache.ts'
import { db, favorStream } from './library.ts'
import { deviceName, feedback, logEvent, session } from './runtime.ts'
import { measure } from './measure.ts'
import { reason } from './network.ts'
import type { Route } from './vod.ts'
import type { PlaybackReport } from './phone-playback.ts'
import { isPhonePlayback } from './shared/phone.ts'

export function mediaInfo(path: unknown) {
  if (typeof path !== 'string') return
  const live = path.match(/^\/media\/(\d+)\.m3u8$/)
  if (live) {
    const row = db
      .prepare(
        `SELECT s.url,e.name,o.title FROM live_streams s JOIN entries e ON e.stream=s.id JOIN sources o ON e.source=o.id WHERE o.enabled=1 AND s.id=?`,
      )
      .get(Number(live[1]))
    if (row)
      return {
        key: 'l' + live[1],
        url: String(row.url),
        name: String(row.name),
        line: String(row.title) + ' #' + live[1],
        mode: '直播',
        id: Number(live[1]),
      }
  }
  const vod = path.match(/^\/media\/v(\d+)-(\d+)-(\d+)\.(?:m3u8|mp4)$/)
  if (vod) {
    const row = db
      .prepare(
        `SELECT v.routes,v.name,v.source,s.title FROM vod_visible v JOIN sources s ON s.id=v.source WHERE v.id=? AND s.enabled=1`,
      )
      .get(Number(vod[1]))
    if (row) {
      const episode = (JSON.parse(String(row.routes)) as Route[])[Number(vod[2])]?.episodes[Number(vod[3])]
      if (episode)
        return {
          key: 'v' + row.source,
          url: episode.url,
          name: row.name + ' · ' + episode.label,
          line: String(row.title),
          mode: '点播',
          id: 0,
        }
    }
  }
}
export function installPlayback(app: Express, cache: VideoCache, report?: PlaybackReport) {
  const api = express.Router()
  app.use('/api/playback', api)
  api.use(
    (req, res, next) => {
      if (
        req.get('X-TVHub') !== '1' ||
        (req.get('Origin') && req.get('Origin') !== 'http://' + req.get('host'))
      )
        return res.sendStatus(403)
      next()
    },
    express.json({ limit: '4kb' }),
  )
  let probes = 0
  api.post('/probe', async (req, res) => {
    const info = mediaInfo(req.body?.path)
    if (!info) return res.status(404).json({ ok: false, error: '线路不可用' })
    if (probes >= 12) return res.status(429).json({ error: '测速请求较多，请稍后重试' })
    const deep = req.body.deep === true
    const controller = new AbortController()
    res.on('close', () => controller.abort())
    probes++
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(deep ? 8500 : 4500)])
      const result = await measure(info.url, signal, { live: !!info.id, cache, deep, force: deep })
      res.json(result)
    } catch (e) {
      if (!controller.signal.aborted) res.json({ ok: false, error: reason(e), ms: deep ? 8500 : 4500 })
    } finally {
      probes--
    }
  })
  api.post('/cache', async (req, res) => {
    const info = mediaInfo(req.body?.path)
    if (!info || info.id) return res.status(404).json({ error: '未找到该集' })
    try {
      if (typeof req.body.pin === 'boolean') {
        if (!res.locals.local) return res.status(403).json({ error: '请在服务电脑上固定缓存' })
        await cache.pin(info.url, req.body.pin)
      }
      res.json({ cached: cache.coverage(info.url), pinned: cache.isPinned(info.url) })
    } catch (e) {
      res.status(400).json({ error: reason(e) })
    }
  })
  api.post('/favorite', (req, res) => {
    const ids = req.body?.ids
    if (!Array.isArray(ids) || ids.length > 150) return res.sendStatus(400)
    for (const id of ids) if (Number.isSafeInteger(id) && id > 0) favorStream(id)
    res.end()
  })
  api.post('/event', (req, res) => {
    const { path, kind, id } = req.body || {}
    const ip = req.socket.remoteAddress || ''
    if (!/^[0-9a-f]{16}$/.test(String(id))) return res.sendStatus(400)
    const key = ip + '/' + id
    if (isPhonePlayback(path)) {
      if (!['playing', 'pause', 'tick', 'stop', 'stall'].includes(kind)) return res.sendStatus(400)
      report?.(req, path, 'web/' + id, kind === 'stop')
      return res.end()
    }
    if (kind === 'stop') {
      session(key, {}, true)
      return res.end()
    }
    const bound = (n: unknown, max: number) => Math.min(max, Math.max(0, Math.round(Number(n) || 0)))
    const height = bound(req.body.height, 8640),
      buffer = bound(req.body.buffer, 3600)
    if (kind === 'tick' || kind === 'pause') {
      const current = session(key, { state: kind === 'tick' ? '播放中' : '已暂停', height, buffer })
      // A long pause or a server restart expires the in-memory session.
      // Restore its metadata on the next heartbeat without counting another start.
      if (!current && kind === 'tick') {
        const info = mediaInfo(path)
        if (info)
          session(key, {
            ip,
            device: deviceName(req.get('User-Agent') || ''),
            name: info.name,
            line: info.line,
            mode: info.mode,
            height,
            buffer,
            state: '播放中',
          })
      }
      return res.end()
    }
    const info = mediaInfo(path)
    if (!info || !['playing', 'failure', 'interruption', 'stall', 'switch'].includes(kind))
      return res.sendStatus(400)
    const first = bound(req.body.first, 60000)
    feedback(info.key, kind, first, height)
    if (kind !== 'playing')
      logEvent(
        info.mode,
        info.name +
          ' · ' +
          info.line +
          ' · ' +
          (kind === 'failure'
            ? '启动失败'
            : kind === 'interruption'
              ? '播放中断'
              : kind === 'stall'
                ? '持续缓冲'
                : '切换备用线路'),
      )
    session(
      key,
      {
        ip,
        device: deviceName(req.get('User-Agent') || ''),
        name: info.name,
        line: info.line,
        mode: info.mode,
        height,
        buffer,
        state: kind === 'stall' ? '缓冲中' : '播放中',
      },
      kind === 'failure' || kind === 'interruption' || kind === 'switch',
    )
    res.end()
  })
}
