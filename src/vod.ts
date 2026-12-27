import { adultCategory, isAdult } from './adult.ts'
import { episodeIssues, versionOf, type Version } from './quality.ts'
import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { httpUrl } from './parse.ts'
import { openRemote, readBytes } from './network.ts'

export interface Episode {
  key: string
  label: string
  url: string
}
export interface Route {
  code: string
  episodes: Episode[]
  version?: Version
  issues?: ReturnType<typeof episodeIssues>
}
const originalDefaults = [
  ['魔都', 'https://caiji.moduapi.cc/api.php/provide/vod/'],
  ['非凡', 'https://api.ffzyapi.com/api.php/provide/vod/'],
  ['光速', 'https://api.guangsuapi.com/api.php/provide/vod/'],
]
const additionalDefaults = [
  ['暴风', 'https://apibfzy.com/api.php/provide/vod/'],
  ['量子', 'https://lzzyapi.com/api.php/provide/vod/'],
  ['厂长', 'https://api.changzhang.tv/api.php/provide/vod/'],
]
export function initVod(db: DatabaseSync, defaults = true) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const first = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vod'").get()
    db.exec(`
 CREATE TABLE IF NOT EXISTS vod(
   id INTEGER PRIMARY KEY AUTOINCREMENT, source INTEGER NOT NULL REFERENCES sources ON DELETE CASCADE,
   remote TEXT NOT NULL, film TEXT NOT NULL, name TEXT, category TEXT, genre TEXT, year TEXT, area TEXT,
   actors TEXT, director TEXT, synopsis TEXT, poster TEXT, remark TEXT, updated TEXT, routes TEXT,
   UNIQUE(source,remote));
 CREATE INDEX IF NOT EXISTS vod_film ON vod(film);
 CREATE INDEX IF NOT EXISTS vod_updated ON vod(updated DESC);
 CREATE TABLE IF NOT EXISTS vod_cursor(source INTEGER PRIMARY KEY REFERENCES sources ON DELETE CASCADE,
  page INTEGER NOT NULL, last TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS vod_history(source INTEGER PRIMARY KEY REFERENCES sources ON DELETE CASCADE,
  pages INTEGER NOT NULL,total INTEGER NOT NULL,started INTEGER NOT NULL,finished INTEGER DEFAULT 0,anchor TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS vod_pages(source INTEGER REFERENCES sources ON DELETE CASCADE,
  page INTEGER NOT NULL,ids TEXT NOT NULL,PRIMARY KEY(source,page));
 CREATE TABLE IF NOT EXISTS vod_archive(source INTEGER REFERENCES sources ON DELETE CASCADE,
  remote TEXT NOT NULL,kind TEXT,reason TEXT,metadata TEXT,PRIMARY KEY(source,remote));
 CREATE TABLE IF NOT EXISTS vod_defaults(address TEXT PRIMARY KEY);
 `)
    if (!db.prepare("SELECT 1 FROM pragma_table_info('vod') WHERE name='adult'").get())
      db.exec('ALTER TABLE vod ADD COLUMN adult INTEGER NOT NULL DEFAULT 0')
    if (!defaults) {
      db.exec('COMMIT')
      return
    }
    // Older databases already received the original set. Never restore a deleted source on restart.
    const add = db.prepare(`INSERT INTO sources(title,address,kind)
      SELECT ?,?,'vod' WHERE NOT EXISTS (
        SELECT 1 FROM sources WHERE kind='vod' AND rtrim(trim(address),'/')=rtrim(?,'/')
      )`)
    if (first) for (const [name, url] of originalDefaults) add.run(name, url, url)
    const mark = db.prepare('INSERT OR IGNORE INTO vod_defaults(address) VALUES(?)')
    for (const [name, url] of additionalDefaults) {
      if (mark.run(url).changes) add.run(name, url, url)
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}
function clean(v: unknown, n = 120) {
  return String(v ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n)
}
export function category(type: string) {
  if (/解说|预告|演唱会|音乐MV/i.test(type)) return ''
  if (adultCategory(type)) return /动漫|动画|里番|裏番/.test(type) ? '动漫' : '电影'
  if (/纪录|记录/.test(type)) return '纪录片'
  if (/动漫|动画|番剧/.test(type)) return '动漫'
  if (/综艺|真人秀/.test(type)) return '综艺'
  if (/短剧|都市|穿越|脑洞|逆袭|古装仙侠|女频|男频|甜宠|言情总裁|重生民国/.test(type)) return '短剧'
  if (/剧$|连续剧|电视剧|美剧|泰剧|剧集/.test(type)) return '电视剧'
  if (/片|电影|剧情|动作|爱情|悬疑|喜剧|科幻|恐怖|冒险/.test(type)) return '电影'
  return ''
}
export function episodeKey(label: string) {
  const normalized = label.normalize('NFKC').replace(/\s+/g, '').toLowerCase()
  const match = normalized.match(/^(?:第|ep|e)?0*(\d+)(?:集|期|话)?$/)
  if (match) return 'n' + match[1]
  return normalized
}
export function parseVod(v: Record<string, unknown>, base: string) {
  const name = clean(v.vod_name),
    type = clean(v.type_name),
    kind = category(type)
  const year = clean(v.vod_year).match(/(?:19|20)\d\d/)?.[0] || ''
  if (!v.vod_id || !name || !kind || !v.vod_play_url) return
  const labels = String(v.vod_play_from ?? '').split('$$$')
  const routes: Route[] = []
  const seen = new Set<string>()
  for (const [i, group] of String(v.vod_play_url).split('$$$').entries()) {
    const episodes: Episode[] = []
    const keys = new Set<string>()
    for (const part of group.split('#')) {
      const separator = part.indexOf('$')
      const raw = part.startsWith('http') ? part : part.slice(separator + 1)
      const url = httpUrl(raw.trim(), base)
      if (!url || !/\.(?:m3u8|mp4)(?:\?|$)/i.test(url) || seen.has(url)) continue
      seen.add(url)
      const label = separator > 0 && !part.startsWith('http') ? clean(part.slice(0, separator), 70) : '正片'
      let key = episodeKey(label) || 'main'
      if (keys.has(key)) key += '-' + episodes.length
      keys.add(key)
      episodes.push({ label, key, url })
    }
    if (!episodes.length) continue
    if (episodes.length === 1 && ['电影', '纪录片'].includes(kind)) episodes[0].key = 'main'
    const issues = episodeIssues(episodes)
    if (episodes.every((x) => /^n\d+$/.test(x.key)))
      episodes.sort((a, b) => Number(a.key.slice(1)) - Number(b.key.slice(1)))
    routes.push({
      code: clean(labels[i], 30) || '线路' + (i + 1),
      episodes,
      version: versionOf(
        name,
        clean(v.vod_remarks),
        clean(v.vod_lang),
        clean(v.vod_version),
        clean(labels[i]),
      ),
      issues,
    })
  }
  if (!routes.length) return
  const normalized = name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(new RegExp(year ? '(?<=.)\\(?' + year + '\\)?$' : '^$'), '')
  const film = createHash('sha256').update([normalized, year, kind].join('|')).digest('hex').slice(0, 24)
  const updated = clean(v.vod_time, 19)
  return {
    remote: String(v.vod_id),
    film,
    name,
    category: kind,
    genre: clean(v.vod_class) || type,
    year,
    area: clean(v.vod_area),
    actors: clean(v.vod_actor, 300),
    director: clean(v.vod_director),
    synopsis: clean(v.vod_content || v.vod_blurb, 1200),
    poster: v.vod_pic ? httpUrl(String(v.vod_pic), base) : '',
    remark: clean(v.vod_remarks, 45),
    updated,
    routes,
  }
}
export function storePage(
  db: DatabaseSync,
  source: number,
  items: Record<string, unknown>[],
  base: string,
  page?: number,
) {
  let added = 0,
    changed = 0,
    removed = 0
  const provider = String(db.prepare('SELECT title FROM sources WHERE id=?').get(source)?.title || '')
  const exists = db.prepare('SELECT 1 FROM vod WHERE source=? AND remote=?')
  const insert =
    db.prepare(`INSERT INTO vod(source,remote,film,name,category,genre,year,area,actors,director,synopsis,poster,remark,updated,routes,adult)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source,remote) DO UPDATE SET
 film=excluded.film,name=excluded.name,category=excluded.category,genre=excluded.genre,year=excluded.year,
 area=excluded.area,actors=excluded.actors,director=excluded.director,synopsis=excluded.synopsis,
 poster=excluded.poster,remark=excluded.remark,updated=excluded.updated,routes=excluded.routes,adult=excluded.adult
 WHERE (film,name,category,genre,year,area,actors,director,synopsis,poster,remark,updated,routes,adult)
   IS NOT (excluded.film,excluded.name,excluded.category,excluded.genre,excluded.year,excluded.area,
      excluded.actors,excluded.director,excluded.synopsis,excluded.poster,excluded.remark,excluded.updated,excluded.routes,excluded.adult)`)
  const archive = db.prepare('INSERT OR REPLACE INTO vod_archive VALUES(?,?,?,?,?)')
  const unarchive = db.prepare('DELETE FROM vod_archive WHERE source=? AND remote=?')
  const unlist = db.prepare('DELETE FROM vod WHERE source=? AND remote=?')
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const item of items) {
      const v = parseVod(item, base)
      if (!item.vod_id) throw Error('片目缺少 ID')
      if (!v) {
        const kind = clean(item.type_name)
        removed += Number(unlist.run(source, String(item.vod_id)).changes)
        archive.run(
          source,
          String(item.vod_id),
          kind,
          category(kind) ? '无支持的直链' : '其他分类',
          JSON.stringify(item),
        )
        continue
      }
      unarchive.run(source, v.remote)
      const present = exists.get(source, v.remote)
      const write = insert.run(
        source,
        v.remote,
        v.film,
        v.name,
        v.category,
        v.genre,
        v.year,
        v.area,
        v.actors,
        v.director,
        v.synopsis,
        v.poster,
        v.remark,
        v.updated,
        JSON.stringify(v.routes),
        Number(adultCategory(clean(item.type_name)) || isAdult(provider, v.name, v.genre, v.remark)),
      )
      if (!present) added++
      else if (write.changes) changed++
    }
    if (added || removed)
      db.prepare('UPDATE sources SET count=max(0,coalesce(count,0)+?) WHERE id=?').run(
        added - removed,
        source,
      )
    if (page)
      db.prepare('INSERT OR REPLACE INTO vod_pages VALUES(?,?,?)').run(
        source,
        page,
        JSON.stringify(items.map((v) => String(v.vod_id))),
      )
    db.exec('COMMIT')
    return { added, changed, removed }
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

export type SyncProgress = { added: number; changed: number; removed: number; bytes: number }
type Item = Record<string, unknown>
export type VodPage = { items: Item[]; pages: number; total: number; bytes?: number }
export async function getPage(
  base: string,
  page: number,
  keyword: string,
  size = 100,
  signal = AbortSignal.timeout(35000),
  maxBytes = 32 * 1024 * 1024,
): Promise<VodPage> {
  const url = new URL(base)
  for (const [key, value] of Object.entries({
    ac: 'detail',
    at: 'json',
    pg: String(page),
    pagesize: String(size),
  }))
    url.searchParams.set(key, value)
  if (keyword) url.searchParams.set('wd', keyword)
  const response = await openRemote(url.href, signal)
  const body = (await readBytes(response, maxBytes)).toString().replace(/^\uFEFF/, '')
  let data
  try {
    data = JSON.parse(body)
  } catch {
    throw Error('采集站没有返回 JSON')
  }
  if (Number(data.code) !== 1 || !Array.isArray(data.list)) throw Error('采集站响应异常')
  if (!keyword && Number(data.page) !== page) throw Error('采集站页码不符')
  const pages = Number(data.pagecount),
    total = Number(data.total)
  if (
    !keyword &&
    (!Number.isSafeInteger(pages) ||
      pages < 1 ||
      !Number.isSafeInteger(total) ||
      total < 1 ||
      !data.list.length)
  )
    throw Error('分页信息不完整或返回空页')
  const limit = Number(data.limit)
  if (
    !keyword &&
    limit > 0 &&
    Math.ceil(total / limit) === pages &&
    data.list.length !== Math.min(limit, total - (page - 1) * limit)
  )
    throw Error('分页记录数不符')
  return { items: data.list, pages, total, bytes: Buffer.byteLength(body) }
}
export function needsHistory(db: DatabaseSync, id: number) {
  return !db.prepare('SELECT 1 FROM vod_history WHERE source=? AND finished>0').get(id)
}
// Bound all VOD subscriptions together, including the initial historical
// scan following a bulk import. A slow host cannot block other origins.
export class PageScheduler {
  private active = 0
  private hosts = new Map<string, number>()
  private waiting = new Set<{ host: string; pressure: () => number; admit: () => void }>()
  private pump() {
    for (const entry of this.waiting) {
      const cap = [6, 2, 1][entry.pressure()] ?? 1
      if (this.active >= cap) break
      const count = this.hosts.get(entry.host) || 0
      if (count >= 2) continue
      this.active++
      this.hosts.set(entry.host, count + 1)
      this.waiting.delete(entry)
      entry.admit()
    }
  }
  async run<T>(url: string, pressure: () => number, read: () => Promise<T>) {
    const host = new URL(url).hostname
    await new Promise<void>((admit) => {
      this.waiting.add({ host, pressure, admit })
      this.pump()
    })
    try {
      return await read()
    } finally {
      const count = this.hosts.get(host)! - 1
      if (count) this.hosts.set(host, count)
      else this.hosts.delete(host)
      this.active--
      this.pump()
    }
  }
}
const pages = new PageScheduler()
export async function syncVod(
  db: DatabaseSync,
  id: number,
  base: string,
  keyword = '',
  fetchPage = getPage,
  pressure = () => 0,
  onPage?: (value: SyncProgress) => void,
) {
  const active = db.prepare("SELECT 1 FROM sources WHERE id=? AND kind='vod' AND enabled=1")
  const check = () => {
    if (!active.get(id)) throw Error('来源已停用')
  }
  let nextRequest = 0
  async function collect(page: number, history = false, size = 100) {
    for (let i = 0; ; i++) {
      check()
      if (fetchPage === getPage) {
        const at = Math.max(Date.now(), nextRequest)
        nextRequest = at + [350, 1200, 4000][pressure()]
        if (at > Date.now()) await wait(at - Date.now())
      }
      let result: VodPage
      try {
        const read = () => {
          check()
          return fetchPage(base, page, keyword, size)
        }
        result = await (fetchPage === getPage ? pages.run(base, pressure, read) : read())
      } catch (e: any) {
        check()
        if (i >= 3 || fetchPage !== getPage) throw Error('第 ' + page + ' 页：' + e.message, { cause: e })
        const delay = e.message.includes('429') ? 60000 : 2000 * 2 ** i
        nextRequest = Math.max(nextRequest, Date.now() + delay)
        await wait(delay)
        continue
      }
      check()
      const changes = storePage(db, id, result.items, base, history ? page : undefined)
      onPage?.({ ...changes, bytes: result.bytes || 0 })
      return result
    }
  }
  // CMS servers can break timestamp ties differently on adjacent pages.
  // Move the page boundary to retrieve both sides in one response.
  async function overlap(page: number, width: number) {
    const offset = (page - 1) * width
    let size = width - 1
    while (size > 1 && offset % size === 0) size--
    if (size > 1) await collect(Math.floor(offset / size) + 1, false, size)
  }
  if (keyword) {
    await collect(1)
    return
  }
  const mark = db.prepare("UPDATE sources SET error='' WHERE id=?")
  mark.run(id)
  const readHistory = db.prepare('SELECT * FROM vod_history WHERE source=?')
  let history = readHistory.get(id)
  if (!history?.finished) {
    const head = await collect(1, true)
    if (history && head.total !== history.total) {
      // Revisit the last partial page after an interrupted scan.
      db.prepare('DELETE FROM vod_pages WHERE source=? AND page>=?').run(
        id,
        Math.min(head.pages, Number(history.pages)),
      )
    }
    db.prepare(
      `INSERT INTO vod_history(source,pages,total,started,anchor) VALUES(?,?,?,?,?)
     ON CONFLICT(source) DO UPDATE SET pages=excluded.pages,total=excluded.total`,
    ).run(id, head.pages, head.total, Date.now(), String(head.items[0].vod_time || ''))
    history = readHistory.get(id)!
  }
  const full = !history.finished
  if (full) {
    const done = new Set(
      db
        .prepare('SELECT page FROM vod_pages WHERE source=?')
        .all(id)
        .map((row) => Number(row.page)),
    )
    let page = 1
    const errors: string[] = []
    async function worker() {
      while (page <= Number(history!.pages) && errors.length < 5) {
        const n = page++
        if (done.has(n)) continue
        check()
        try {
          await collect(n, true)
        } catch (e: any) {
          errors.push(e.message)
          db.prepare('UPDATE sources SET error=? WHERE id=?').run(e.message, id)
        }
      }
    }
    const results = await Promise.allSettled([worker(), worker(), worker()])
    for (const r of results) if (r.status === 'rejected') throw r.reason
    if (errors.length) throw Error(errors[0] + '，下轮自动补采')
    const count = db
      .prepare('SELECT count(*) n FROM vod_pages WHERE source=? AND page BETWEEN 1 AND ?')
      .get(id, history.pages)!
    if (count.n !== history.pages) throw Error('历史分页有缺口')
  }
  // Catch up changes made during a full scan before moving the watermark.
  const last = full ? history.anchor : db.prepare('SELECT last FROM vod_cursor WHERE source=?').get(id)?.last
  const head = await collect(1)
  const newest = String(head.items[0].vod_time || '')
  let current = head
  for (let n = 2; n <= head.pages; n++) {
    const oldest = String(current.items.at(-1)?.vod_time || '')
    if (last && oldest && oldest < String(last)) break
    const previous = current
    current = await collect(n)
    if (!full && previous.items.at(-1)?.vod_id === current.items[0]?.vod_id)
      await overlap(n, head.items.length)
  }
  if (full) {
    // A moving list may gain a partial page while the workers are running.
    if (head.total !== history.total) {
      for (let n = Math.min(Number(history.pages), head.pages); n <= head.pages; n++) await collect(n, true)
      db.prepare('UPDATE vod_history SET pages=?,total=? WHERE source=?').run(head.pages, head.total, id)
      db.prepare('DELETE FROM vod_pages WHERE source=? AND page>?').run(id, head.pages)
    }
    const countLocal = () =>
      Number(
        db
          .prepare(
            'SELECT count(*) n FROM (SELECT remote FROM vod WHERE source=? UNION ALL SELECT remote FROM vod_archive WHERE source=?)',
          )
          .get(id, id)?.n,
      )
    let local = countLocal()
    if (local < head.total) {
      const duplicates = db
        .prepare(
          `SELECT DISTINCT max(page) AS boundary
        FROM vod_pages,json_each(ids) WHERE source=? GROUP BY value HAVING count(*)>1`,
        )
        .all(id)
      for (const row of duplicates) {
        await overlap(Number(row.boundary), head.items.length)
        local = countLocal()
        if (local >= head.total) break
      }
    }
    if (local < head.total) {
      // Only reset scan markers. Preserve the library and the original watermark.
      db.prepare('DELETE FROM vod_pages WHERE source=?').run(id)
      throw Error('本地仅有 ' + local + ' / ' + head.total + ' 条，下轮重新核查分页')
    }
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    const now = Date.now()
    db.prepare('INSERT OR REPLACE INTO vod_cursor VALUES(?,?,?)').run(id, head.pages + 1, newest)
    if (full) db.prepare('UPDATE vod_history SET finished=? WHERE source=?').run(now, id)
    db.prepare("UPDATE sources SET updated=?,error='' WHERE id=?").run(now, id)
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

// Refresh one expired record without advancing the site's sync cursor.
// A changed remote ID, title/year/category or disabled provider is rejected.
export async function refreshRecord(db: DatabaseSync, film: string, path: string) {
  const rowId = Number(path.match(/^\/media\/v(\d+)-/)?.[1])
  if (!rowId) return false
  const find = db.prepare(
    "SELECT v.source,v.remote,s.address FROM vod_visible v JOIN sources s ON s.id=v.source WHERE v.id=? AND v.film=? AND s.enabled=1 AND s.kind='vod'",
  )
  const row = find.get(rowId, film)
  if (!row) return false
  const url = new URL(String(row.address))
  url.searchParams.set('ids', String(row.remote))
  url.searchParams.set('ac', 'detail')
  url.searchParams.set('at', 'json')
  const response = await openRemote(url.href, AbortSignal.timeout(12000))
  const data = JSON.parse((await readBytes(response, 4 * 1024 * 1024)).toString().replace(/^\uFEFF/, ''))
  if (!Array.isArray(data.list) || !find.get(rowId, film)) return false
  const match = data.list.find((x: Item) => String(x.vod_id) === String(row.remote))
  if (!match || parseVod(match, url.href)?.film !== film) return false
  storePage(db, Number(row.source), [match], url.href)
  return true
}
