import type { VodPageResult, Detail } from './shared/vod.ts'
import { catalogJson } from './assets.ts'
import type { VideoCache } from './video-cache.ts'
import { bytes as traffic, history } from './runtime.ts'
import { streamLogo } from './library.ts'
import { versionOf, episodeIssues } from './quality.ts'
import type { Express } from 'express'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { readCatalog } from './catalog.ts'
import type { WebQuery } from './catalog-query.ts'
import { db, status } from './library.ts'
import { openRemote, readBytes } from './network.ts'
import type { Route } from './vod.ts'
const from = ' FROM vod_visible v JOIN sources s ON v.source=s.id WHERE s.enabled=1 '
export function pick(film: string) {
  return db.prepare('SELECT v.*,s.title AS provider' + from + 'AND v.film=? ORDER BY s.id,v.id').all(film)
}
export function resolveVodInfo(key: string) {
  const match = key.match(/^v([0-9]+)-([0-9]+)-([0-9]+)$/)
  if (!match) return
  const row = db
    .prepare('SELECT v.routes,v.name,v.source,s.title' + from + 'AND v.id=?')
    .get(Number(match[1]))
  if (!row) return
  const routes: Route[] = JSON.parse(String(row.routes))
  const group = routes[Number(match[2])]
  const episode = group?.episodes[Number(match[3])]
  if (!episode) return
  return {
    url: episode.url,
    name: row.name + ' · ' + episode.label,
    line: String(row.title) + (routes.length > 1 ? ' · ' + group.code : ''),
    key: 'v' + row.source,
    mode: '点播',
    id: 0,
  }
}
export function resolveVod(key: string) {
  return resolveVodInfo(key)?.url
}
const posterDirectory = 'data/posters'
const fetching = new Map<string, ReturnType<typeof image>>()
function poster(url: string) {
  let result = fetching.get(url)
  if (!result) {
    result = image(url).finally(() => fetching.delete(url))
    fetching.set(url, result)
  }
  return result
}
async function image(url: string) {
  const path = posterDirectory + '/' + createHash('sha256').update(url).digest('hex')
  const local = await readFile(path).catch(() => null)
  const bytes = local ?? (await readBytes(await openRemote(url, AbortSignal.timeout(6000)), 4 * 1024 * 1024))
  const type =
    bytes[0] === 255 && bytes[1] === 216
      ? 'jpeg'
      : bytes.toString('ascii', 1, 4) === 'PNG'
        ? 'png'
        : bytes.toString('ascii', 8, 12) === 'WEBP'
          ? 'webp'
          : ''
  if (!type) throw Error('非图片')
  if (!local) {
    traffic('poster', bytes.length)
    await writeFile(path, bytes, { flag: 'wx' }).catch(() => {})
  }
  return { type, bytes }
}
export type SavedPaths = (film: string) => ReadonlyMap<string, string>
export function installVod(app: Express, cache?: VideoCache, savedPaths?: SavedPaths) {
  mkdirSync(posterDirectory, { recursive: true })
  app.get('/api/logos/:id', async (req, res) => {
    const url = streamLogo(Number(req.params.id))
    if (url)
      try {
        const { type, bytes } = await poster(url)
        return res
          .type('image/' + type)
          .set('Cache-Control', 'private, max-age=86400')
          .send(bytes)
      } catch {}
    res.sendStatus(404)
  })
  app.get('/api/vod', async (req, res) => {
    const params: WebQuery = {}
    for (const key of ['q', 'year', 'category', 'area', 'ids', 'page', 'view', 'sort'] as const) {
      if (req.query[key]) params[key] = String(req.query[key]).slice(0, key === 'ids' ? 2500 : 120)
    }
    try {
      const data = await readCatalog(db, 'web', params)
      const active = status().updating
      const syncing =
        active.length > 0 &&
        db
          .prepare("SELECT id FROM sources WHERE kind='vod' AND enabled=1")
          .all()
          .some((s) => active.includes(Number(s.id)))
      await catalogJson(res, { ...data, syncing } satisfies VodPageResult)
    } catch (error) {
      console.warn('片库查询失败', error)
      res.status(503).json({ error: '片库暂时不可用，请稍后重试' })
    }
  })
  app.get(
    [
      '/api/vod/:film/poster',
      '/emby/Items/:film/Images/:type{/:index}',
      '/Items/:film/Images/:type{/:index}',
    ],
    async (req, res) => {
      const rows = db
        .prepare('SELECT DISTINCT poster' + from + "AND film=? AND poster<>'' ORDER BY s.id")
        .all(String(req.params.film).slice(0, 24))
      for (const row of rows) {
        try {
          const { type, bytes } = await poster(String(row.poster))
          return res
            .type('image/' + type)
            .set('Cache-Control', 'private, max-age=86400')
            .send(bytes)
        } catch {}
      }
      res.sendStatus(404)
    },
  )
  app.get('/api/vod/:film', (req, res) => {
    const rows = pick(req.params.film)
    if (!rows.length) return res.status(404).json({ error: '片目已下架或来源已停用' })
    const { film, name, year, category, area, genre } = rows[0] as unknown as Detail
    const field = (key: string) =>
      rows.map((r) => String(r[key] || '')).find((v) => v && !/^(暂无|未知|不详|无)$/.test(v)) || ''
    const actors = field('actors'),
      director = field('director')
    const synopsis = rows.find((row) => String(row.synopsis).length > 10)?.synopsis || rows[0].synopsis
    const saved = savedPaths?.(String(film))
    const routes = rows.flatMap((row) => {
      const groups: Route[] = JSON.parse(String(row.routes))
      return groups.map((g, i) => ({
        id: row.id + '-' + i,
        provider: Number(row.source),
        health: history('v' + row.source),
        version: g.version || versionOf(String(row.name), String(row.remark), g.code),
        issues: g.issues || episodeIssues(g.episodes),
        name: row.provider + (groups.length > 1 ? ' · ' + g.code : ''),
        episodes: g.episodes.map(({ key, label, url }, j) => {
          const path =
            '/media/v' + row.id + '-' + i + '-' + j + (/\.mp4(?:\?|$)/i.test(url) ? '.mp4' : '.m3u8')
          return {
            version: versionOf(label),
            cached: cache?.coverage(url) || undefined,
            pinned: cache?.isPinned(url) || undefined,
            local: saved?.get(path),
            key,
            label,
            path,
          }
        }),
      }))
    })
    return catalogJson(res, {
      film,
      name,
      year,
      category,
      area,
      genre,
      actors,
      director,
      synopsis: String(synopsis || ''),
      routes,
    } satisfies Detail)
  })
}
