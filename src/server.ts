import { installAssets, catalogJson } from './assets.ts'
import { subscriptions } from './subscriptions.ts'
import { installPlayback } from './playback-api.ts'
import { installMonitor } from './monitor.ts'
import { createUpdateChecker, installUpgrade } from './updates.ts'
import { installRuntime } from './runtime.ts'
import { startCatalog, readCatalog, maintenance, setCatalogPressure } from './catalog.ts'
import express from 'express'
import { clientAccess } from './local-host.ts'
import { networkInterfaces } from 'node:os'
import { spawn } from 'node:child_process'
import cron from 'node-cron'
import ipaddr from 'ipaddr.js'
import {
  db,
  syncAll,
  syncSource,
  scheduleChecks,
  status,
  addSource,
  clean,
  invalidateGuide,
  catalog,
  guide,
  resolveStream,
} from './library.ts'
import { VideoCache } from './video-cache.ts'
import { installMedia } from './media.ts'
import { checkUrl, reason } from './network.ts'
import { parseList } from './parse.ts'
import { installAuth } from './auth.ts'
import { installVod, resolveVod } from './vod-api.ts'
import { installDownloads } from './downloads.ts'
import { installIptv, liveUrls } from './iptv.ts'
import { installViewers, viewers } from './viewers.ts'
import { installEmby } from './emby.ts'

startCatalog(db, 'data/tvhub.db')
const app = express()
const port = Number(process.env.PORT || 3000)
const localOnly = process.env.TVHUB_LOCAL_ONLY === '1'
// Prefer the home network over VPN and virtual adapters in the client setup page.
const virtual = (name: string) =>
  Number(/virtual|vmware|vethernet|wintun|vpn|tunnel|docker|loopback/i.test(name))
const lanInterfaces = Object.entries(networkInterfaces())
  .sort(([a], [b]) => virtual(a) - virtual(b))
  .flatMap(([, addresses]) => addresses || [])
  .filter((a) => a?.family === 'IPv4' && ipaddr.process(a.address).range() === 'private')
const lan = lanInterfaces.map((entry) => entry.address)
app.disable('x-powered-by')
app.use((req, res, next) => {
  const access = clientAccess(req.hostname, req.socket.remoteAddress!, req.socket.localAddress, lanInterfaces)
  if (!access) return res.sendStatus(403)
  res.locals.local = access === 'local'
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy':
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
  catalogJson(res, { ...status(), local: res.locals.local, rows: catalog() }),
)
app.get('/api/guide', (req, res) => res.json(guide(String(req.query.name))))
installAuth(app)
const serverId = installViewers(app)
const videoCache = new VideoCache()
const downloads = installDownloads(app, db, undefined, undefined, videoCache)
installVod(app, videoCache, downloads.localFile)
installPlayback(app, videoCache)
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
app.get('/api/admin', async (_req, res) => {
  await videoCache.ready
  res.json({
    cache: videoCache.status(),
    updates: updates.status,
    local: res.locals.local,
    sources: db
      .prepare(
        `SELECT s.id,title,kind,CASE WHEN kind='inline' THEN '' ELSE address END AS address,enabled,updated,error,count,
          h.total,h.pages,h.started,h.finished,c.action AS changing,c.processed,
          (SELECT count(*) FROM vod_pages WHERE source=s.id) AS done,
          (SELECT count(*) FROM vod_archive WHERE source=s.id) AS archived
          FROM sources s LEFT JOIN vod_history h ON s.id=h.source LEFT JOIN vod_changes c ON c.source=s.id ORDER BY s.id`,
      )
      .all(),
    lan: localOnly ? [] : lan,
    port,
    viewers: viewers(),
    guides: db
      .prepare(
        "SELECT g.source,g.address FROM guide_suggestions g WHERE NOT EXISTS(SELECT 1 FROM sources WHERE kind='epg' AND address=g.address)",
      )
      .all(),
    vod: await readCatalog(db, 'stats', null),
  })
})
app.post('/api/admin/add', (req, res) => {
  try {
    const { title, kind, address } = req.body || {}
    if (kind === 'batch') {
      const entries = subscriptions(address, req.body.defaultKind === 'vod' ? 'vod' : 'list')
      const exists = db.prepare('SELECT 1 FROM sources WHERE kind=? AND address=?')
      const ids: number[] = []
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const entry of entries) {
          if (!exists.get(entry.kind, entry.address))
            ids.push(addSource(entry.title, entry.kind, entry.address))
        }
        db.exec('COMMIT')
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
      for (const id of ids) void syncSource(id)
      return res.json({ added: ids.length, skipped: entries.length - ids.length })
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
const serveMedia = installMedia(app, resolveStream, resolveVod, liveUrls, undefined, videoCache)
installEmby(app, serverId, serveMedia)
installAssets(app)
app.get(['/admin', '/vod'], (_req, res) => res.sendFile('index.html', { root: 'dist' }))
const server = app.listen(port, localOnly ? '127.0.0.1' : '0.0.0.0', () => {
  const home = 'http://127.0.0.1:' + port
  console.log('TVHub 已启动，按 Ctrl+C 停止服务。')
  console.log('影视点播  ' + home + '/')
  console.log('电视直播  ' + home + '/?view=0')
  console.log('管理后台  ' + home + '/admin')
  console.log('直播订阅  ' + home + '/live.m3u  节目单  ' + home + '/epg.xml')
  console.log('首次观看账号 home，密码见 data\\initial-viewer.txt')
  console.log('管理员账号 admin，首次密码见 data\\initial-admin.txt')
  if (!localOnly) for (const ip of lan) console.log('局域网    http://' + ip + ':' + port + '/')
  if (process.platform === 'win32' && process.argv.includes('--open')) {
    spawn('rundll32.exe', ['url.dll,FileProtocolHandler', home + '/vod'], {
      windowsHide: true,
      stdio: 'ignore',
    })
      .on('error', () => console.warn('请手动在浏览器中打开观看地址。'))
      .unref()
  }
  if (updates.status.automatic) {
    void updates.check()
    setInterval(updates.check, 24 * 60 * 60 * 1000).unref()
  }
  syncAll()
  scheduleChecks()
  cron.schedule('*/10 * * * *', () => {
    syncAll()
    scheduleChecks()
  })
})
server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EADDRINUSE') throw error
  console.error('端口 ' + port + ' 已被占用，请检查 TVHub 是否已启动，或修改 PORT 后重试。')
  process.exitCode = 1
})
