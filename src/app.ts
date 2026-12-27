import type { ChannelList } from './shared/live.ts'
import type { AdminOverview } from './shared/admin.ts'
import { parseRule, readRules } from './vod-rules.ts'
import { installAssets, catalogJson } from './assets.ts'
import { StoreSubscriptions } from './stores.ts'
import { subscriptions } from './subscriptions.ts'
import { importSources } from './import-sources.ts'
import { installPlayback } from './playback-api.ts'
import { installMonitor } from './monitor.ts'
import { createUpdateChecker, installUpgrade } from './updates.ts'
import { installRuntime } from './runtime.ts'
import { openEgress } from './egress.ts'
import { mediaPorts } from './outbound-ports.ts'
import { startCatalog, readCatalog, maintenance, setCatalogPressure } from './catalog.ts'
import express from 'express'
import { clientAccess, publishedHost } from './local-host.ts'
import { networkInterfaces } from 'node:os'
import { createServer } from 'node:http'
import ipaddr from 'ipaddr.js'
import {
  db,
  openLibrary,
  syncAll,
  syncSource,
  scheduleChecks,
  status,
  addSource,
  clean,
  invalidateGuide,
  catalog,
  guide,
  resolveLiveInfo,
} from './library.ts'
import { VideoCache } from './video-cache.ts'
import { installMedia } from './media.ts'
import { checkUrl, reason } from './network.ts'
import { parseList } from './parse.ts'
import { installAuth } from './auth.ts'
import { installVod, resolveVodInfo } from './vod-api.ts'
import { installPhoneDownloads } from './phone-downloads.ts'
import { phoneRetentionHours } from './phone-retention.ts'
import { maxPhoneHours, validPhoneHours } from './shared/phone.ts'
import { installDownloads } from './downloads.ts'
import { installIptv, liveUrls, liveName } from './iptv.ts'
import { installViewers, viewers } from './viewers.ts'
import { installEmby } from './emby.ts'

export function createService(port: number, localOnly: boolean, development = false) {
  if (development && (!localOnly || process.env.TVHUB_OFFLINE !== '1'))
    throw Error('开发实例必须在本地离线运行')
  openLibrary('data/tvhub.db', { defaults: !development })
  startCatalog(db, 'data/tvhub.db')
  const app = express()
  const server = createServer(app)
  const published = publishedHost(process.env.TVHUB_PUBLIC_HOST)
  // Prefer the home network over VPN and virtual adapters in the client setup page.
  const virtual = (name: string) =>
    Number(/virtual|vmware|vethernet|wintun|vpn|tunnel|docker|loopback/i.test(name))
  const lanInterfaces = Object.entries(networkInterfaces())
    .sort(([a], [b]) => virtual(a) - virtual(b))
    .flatMap(([, addresses]) => addresses || [])
    .filter((a) => a?.family === 'IPv4' && ipaddr.process(a.address).range() === 'private')
  const lan = published ? [published] : lanInterfaces.map((entry) => entry.address)
  app.disable('x-powered-by')
  app.use((req, res, next) => {
    if (development && !['127.0.0.1', 'localhost'].includes(req.hostname ?? '')) return res.sendStatus(403)
    const access = clientAccess(
      req.hostname,
      req.socket.remoteAddress!,
      req.socket.localAddress,
      lanInterfaces,
      published,
    )
    if (!access) return res.sendStatus(403)
    res.locals.local = access === 'local'
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Security-Policy':
        (development ? "connect-src 'self' ws://127.0.0.1:* ws://localhost:*; " : '') +
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'",
    })
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store')
    next()
  })
  installRuntime(app, setCatalogPressure)
  app.get('/api/status', (_req, res) =>
    res.json({
      api: 2,
      service: 'TVHub',
      local: res.locals.local,
      ...(res.locals.local && { version: updates.status.current, upgrading: upgrading() }),
    }),
  )
  app.get('/api/channels', (_req, res) =>
    catalogJson(res, { ...status(), local: res.locals.local, rows: catalog() } satisfies ChannelList),
  )
  app.get('/api/guide', (req, res) => res.json(guide(String(req.query.name))))
  installAuth(app)
  const ranges = mediaPorts && [mediaPorts.primary, mediaPorts.fallback].map((p) => p.first + '-' + p.last)
  const egress = openEgress(app, 'data/egress.db', ranges)
  server.once('close', egress.close)
  const stores = new StoreSubscriptions(db, syncSource)
  server.once('close', () => stores.close())
  app.post('/api/admin/stores', (req, res) => {
    try {
      const { action, id, title, address } = req.body || {}
      if (action === 'add') return res.json({ id: stores.add(title, address) })
      stores.change(action, Number(id))
      res.json({ ok: true })
    } catch (error) {
      res.status(400).json({ error: reason(error) })
    }
  })
  const serverId = installViewers(app)
  const videoCache = new VideoCache()
  const downloads = installDownloads(app, db, undefined, undefined, videoCache)
  const phones = installPhoneDownloads(app, db, downloads.completedFile, { cache: videoCache })
  server.once('close', phones)
  const local = phones.playback(downloads)
  installVod(app, videoCache, local.savedPaths)
  installPlayback(app, videoCache, local.report)
  installMonitor(app, videoCache, downloads)
  const updates = createUpdateChecker()
  const upgrading = installUpgrade(app, updates.status, () => {
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 3000).unref()
  })
  app.post('/api/admin/updates', async (_req, res) => {
    res.json(await updates.check())
  })
  app.post('/api/admin/cache', async (req, res) => {
    try {
      res.json(await videoCache.configure(req.body?.limitGB, req.body?.action === 'clear'))
    } catch (e) {
      res.status(400).json({ error: reason(e) })
    }
  })
  app.post('/api/admin/adult', async (req, res) => {
    const show = req.body?.showAdult
    if (typeof show !== 'boolean') return res.status(400).json({ error: '成人影片开关必须为布尔值' })
    try {
      await maintenance({ action: 'adult', id: 0, show })
      res.json({ showAdult: show })
    } catch {
      res.status(500).json({ error: '未能保存片库设置' })
    }
  })
  app.get('/api/admin/vod-rules', (_req, res) => res.json(readRules(db)))
  app.get('/api/admin/vod-rules/films', async (req, res) => {
    const q = String(req.query.q ?? '')
      .trim()
      .slice(0, 120)
    const page = Math.max(1, Math.min(100000, Math.floor(Number(req.query.page) || 1)))
    try {
      res.json(await readCatalog(db, 'ruleFilms', { q, page }))
    } catch {
      res.status(503).json({ error: '片库暂时不可用，请稍后重试' })
    }
  })
  app.post('/api/admin/vod-rules/preview', async (req, res) => {
    try {
      const rule = parseRule(req.body)
      if (rule.kind !== 'keywords') throw Error('请填写要预览的关键词')
      res.json({ matched: await readCatalog(db, 'preview', rule.words) })
    } catch (e) {
      res.status(400).json({ error: reason(e) })
    }
  })
  app.post('/api/admin/vod-rules', async (req, res) => {
    try {
      const rule = parseRule(req.body)
      await maintenance({ action: 'rule', id: 0, rule })
      res.json(readRules(db))
    } catch (e) {
      res.status(400).json({ error: reason(e) })
    }
  })
  app.post('/api/admin/phone-retention', (req, res) => {
    const hours = req.body?.hours
    if (!validPhoneHours(hours))
      return res.status(400).json({ error: '保留时间须为 1 到 ' + maxPhoneHours + ' 之间的整数小时' })
    try {
      db.prepare('INSERT OR REPLACE INTO phone_settings(id,hours) VALUES(1,?)').run(hours)
      res.json({ hours })
    } catch {
      res.status(500).json({ error: '未能保存手机下载保留时间' })
    }
  })
  app.get('/api/admin', async (_req, res) => {
    await videoCache.ready
    res.json({
      cache: videoCache.status(),
      showAdult: db.prepare('SELECT show_adult FROM vod_settings WHERE id=1').get()?.show_adult === 1,
      phoneRetentionHours: phoneRetentionHours(db),
      updates: updates.status,
      local: res.locals.local,
      stores: stores.list(),
      sources: db
        .prepare(
          `SELECT s.id,title,kind,CASE WHEN kind='inline' THEN '' ELSE address END AS address,enabled,updated,error,count,
            h.total,h.pages,h.started,h.finished,c.action AS changing,c.processed,
            (SELECT count(*) FROM vod_pages WHERE source=s.id) AS done,
            (SELECT count(*) FROM vod_archive WHERE source=s.id) AS archived
            FROM sources s LEFT JOIN vod_history h ON s.id=h.source LEFT JOIN vod_changes c ON c.source=s.id ORDER BY s.id`,
        )
        .all() as unknown as AdminOverview['sources'],
      lan: localOnly ? [] : lan,
      port: (server.address() as import('node:net').AddressInfo | null)?.port ?? port,
      viewers: viewers(),
      guides: db
        .prepare(
          "SELECT g.source,g.address FROM guide_suggestions g WHERE NOT EXISTS(SELECT 1 FROM sources WHERE kind='epg' AND address=g.address)",
        )
        .all() as unknown as AdminOverview['guides'],
      vod: await readCatalog(db, 'stats', null),
    } satisfies AdminOverview)
  })
  app.post('/api/admin/add', (req, res) => {
    try {
      const { title, kind, address } = req.body || {}
      if (kind === 'file' || kind === 'batch') {
        const entries =
          kind === 'file'
            ? req.body.sources
            : subscriptions(address, req.body.defaultKind === 'vod' ? 'vod' : 'list')
        const result = importSources(db, entries)
        for (const id of result.sources) void syncSource(id)
        for (const id of result.stores) stores.change('sync', id)
        return res.json({ added: result.added, skipped: result.skipped })
      }
      if (
        !['list', 'epg', 'inline', 'vod'].includes(kind) ||
        typeof title !== 'string' ||
        !title.trim() ||
        typeof address !== 'string' ||
        !address.trim()
      )
        throw Error('请填写名称和来源')
      if (kind === 'inline') parseList(address)
      else checkUrl(address)
      if (db.prepare('SELECT 1 FROM sources WHERE kind=? AND address=?').get(kind, address.trim()))
        throw Error('该来源已添加')
      const id = addSource(title.trim().slice(0, 80), kind, address.trim())
      void syncSource(id)
      res.json({ id })
    } catch (e) {
      res.status(400).json({ error: reason(e) })
    }
  })
  app.post('/api/admin/:action', async (req, res) => {
    const id = Number(req.body?.id) || 0
    try {
      switch (req.params.action) {
        case 'collect': {
          const keyword = String(req.body?.keyword || '')
            .trim()
            .slice(0, 80)
          if (!keyword) return res.status(400).json({ error: '请输入片名' })
          syncAll(true, 'vod', keyword)
          break
        }
        case 'sync':
          if (id) void syncSource(id)
          else syncAll(true, req.body?.kind === 'vod' ? 'vod' : 'live')
          break
        case 'check':
          scheduleChecks(true, id)
          break
        case 'remove':
          await maintenance({ action: 'remove', id })
          invalidateGuide()
          clean()
          break
        case 'toggle':
          await maintenance({ action: 'toggle', id })
          invalidateGuide()
          void syncSource(id)
          break
        default:
          return res.sendStatus(404)
      }
      res.json(status())
    } catch (error) {
      res.status(400).json({ error: reason(error) })
    }
  })
  installIptv(app)
  const serveMedia = installMedia(
    app,
    resolveLiveInfo,
    resolveVodInfo,
    liveUrls,
    undefined,
    videoCache,
    local.playbackFile,
    liveName,
  )
  installEmby(app, serverId, serveMedia, local.savedPaths, local.report)
  if (!development) {
    installAssets(app)
    app.get(['/admin', '/vod'], (_req, res) => res.sendFile('index.html', { root: 'dist' }))
  }
  return { app, server, updates, lan, downloads, stores }
}
