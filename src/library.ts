import type { Line } from './shared/live.ts'
import { recheckDelay, cleanChannel, domesticChannel, mergeSchedule } from './health.ts'
import { history, pressure, logEvent, syncResult, bytes as countBytes } from './runtime.ts'
import { openDatabase, insertSource } from './database.ts'
import { needsHistory, type SyncProgress } from './vod.ts'
import { maintenance, type Maintenance } from './catalog.ts'
import { applyMaintenance } from './maintenance.ts'
import { probe, checkProgress } from './media.ts'
import { withMedia } from './egress.ts'
import { blockedHosts, openRemote, readBytes, reason } from './network.ts'

// One process owns one library and its scheduler. Tests can also use openDatabase directly.
export let db: ReturnType<typeof openDatabase>
export function openLibrary(file = 'data/tvhub.db', options?: Parameters<typeof openDatabase>[1]) {
  if (db?.isOpen) throw Error('片库已打开')
  db = openDatabase(file, options)
  // 按规范化 URL 的前缀走索引，避免每次选线都重新解析整库。端口或路径分隔符保证只匹配完整 IP。
  db.exec(`CREATE TEMP TABLE blocked_prefixes(prefix TEXT PRIMARY KEY);
    CREATE TEMP VIEW live_streams AS SELECT * FROM streams WHERE id NOT IN (
      SELECT s.id FROM blocked_prefixes b JOIN streams s
      ON s.url >= b.prefix AND s.url < b.prefix || char(0x10ffff)
    )`)
  const add = db.prepare('INSERT INTO blocked_prefixes VALUES(?)')
  for (const host of blockedHosts)
    for (const scheme of ['http://', 'https://']) {
      add.run(scheme + host + ':')
      add.run(scheme + host + '/')
    }
  return db
}
export function addSource(title: string, kind: string, address: string, category = '其他') {
  return insertSource(db, title, kind, address, category)
}
export function clean() {
  db.exec('DELETE FROM streams WHERE id NOT IN (SELECT stream FROM entries)')
}
const updating = new Set<number>()
const subscriptionsRunning = new Set<number>()
const queuedSubscriptions: (() => void)[] = []
function admitSubscription(id: number) {
  return new Promise<void>((resolve) => {
    const enter = () => {
      subscriptionsRunning.add(id)
      resolve()
    }
    if (subscriptionsRunning.size < Math.max(1, 4 - pressure() * 2)) enter()
    else queuedSubscriptions.push(enter)
  })
}
function leaveSubscription(id: number) {
  subscriptionsRunning.delete(id)
  while (queuedSubscriptions.length && subscriptionsRunning.size < Math.max(1, 4 - pressure() * 2))
    queuedSubscriptions.shift()!()
}
export async function syncSource(id: number, keyword = '') {
  const source = db.prepare('SELECT * FROM sources WHERE id=? AND enabled=1').get(id)
  if (!source || updating.has(id) || db.prepare('SELECT 1 FROM vod_changes WHERE source=?').get(id)) return
  updating.add(id)
  if (source.kind !== 'vod' && source.kind !== 'inline') await admitSubscription(id)
  const started = Date.now()
  let added = 0,
    changed = 0,
    removed = 0,
    error = ''
  const progress = () => syncResult(id, { added, changed, removed, error, elapsed: Date.now() - started })
  function onPage(page: SyncProgress) {
    added += page.added
    changed += page.changed
    removed += page.removed
    countBytes('sync', page.bytes)
    progress()
  }
  progress()
  try {
    if (!db.prepare('SELECT 1 FROM sources WHERE id=? AND enabled=1').get(id)) return
    const execute = (task: Maintenance) =>
      maintenance(task, onPage) ?? applyMaintenance(db, task, pressure, onPage)
    if (source.kind === 'vod') {
      await execute({ action: 'sync', id, address: String(source.address), keyword })
      return
    }
    let data: Uint8Array
    let base: string | undefined
    if (source.kind !== 'inline') {
      const r = await openRemote(String(source.address), AbortSignal.timeout(35000))
      data = await readBytes(r, 24 * 1024 * 1024)
      countBytes('sync', data.byteLength)
      base = r.url
    } else data = Buffer.from(String(source.address))
    const count = await execute({
      action: 'live',
      id,
      data,
      base,
      group: String(source.category),
      guide: source.kind === 'epg',
    })
    invalidateGuide()
    console.log(source.title, source.kind, count)
    if (source.kind !== 'epg') scheduleChecks()
  } catch (e) {
    db.prepare('UPDATE sources SET error=? WHERE id=?').run(reason(e), id)
    error = reason(e)
    console.warn(source.title, error)
    logEvent('采集', String(source.title) + ' · ' + error)
  } finally {
    updating.delete(id)
    if (subscriptionsRunning.has(id)) leaveSubscription(id)
    progress()
  }
}
export function syncAll(force = false, kind?: 'vod' | 'live', keyword = '') {
  for (const s of db.prepare('SELECT * FROM sources WHERE enabled=1').all()) {
    if (kind && (s.kind === 'vod') !== (kind === 'vod')) continue
    if (
      force ||
      (s.kind === 'vod' && needsHistory(db, Number(s.id))) ||
      Date.now() - Number(s.updated) > (s.kind === 'vod' ? 1 : s.kind === 'epg' ? 12 : 6) * 3600000
    )
      void syncSource(Number(s.id), keyword)
  }
}
const active =
  ' FROM live_streams s JOIN entries e ON e.stream=s.id JOIN sources o ON o.id=e.source WHERE o.enabled=1 '
export function resolveLiveInfo(id: number) {
  const row = db.prepare('SELECT s.url,e.name,e.category,o.title' + active + ' AND s.id=?').get(id)
  if (row)
    return {
      url: String(row.url),
      name: String(row.name),
      category: String(row.category),
      line: String(row.title) + ' #' + id,
      id,
      mode: '直播',
      key: 'l' + id,
    }
}
export const resolveStream = (id: number) => resolveLiveInfo(id)?.url
const queued = new Set<number>(),
  running = new Set<number>(),
  verifying = new Set<number>()
const favorites = new Map<number, number>()
export function favorStream(id: number) {
  if (favorites.size >= 500) favorites.delete(favorites.keys().next().value!)
  favorites.set(id, Date.now() + 24 * 3600000)
}
function frequent(id: number) {
  return (favorites.get(id) || 0) > Date.now() || (history('l' + id)?.lastGood || 0) > Date.now() - 86400000
}
export function scheduleChecks(force = false, id?: number) {
  if (id && force && !running.has(id) && !verifying.has(id)) {
    queued.delete(id)
    const stream = resolveLiveInfo(id)
    if (stream && running.size < 8) {
      running.add(id)
      void run(stream)
      return
    }
  }
  const rows = db
    .prepare(
      'SELECT DISTINCT s.id,s.checked,s.error,s.failures' +
        active +
        "ORDER BY CASE WHEN name IN ('浙江卫视','CCTV-13','CCTV-9','CCTV-1','湖南卫视') THEN 0 ELSE 1 END, s.checked,s.id",
    )
    .all()
  rows.sort((a, b) => Number(frequent(Number(b.id))) - Number(frequent(Number(a.id))))
  for (const row of rows) {
    const n = Number(row.id)
    if (id && n !== id) continue
    if (
      !running.has(n) &&
      !verifying.has(n) &&
      (force ||
        Date.now() - Number(row.checked) > recheckDelay(String(row.error), Number(row.failures), frequent(n)))
    )
      queued.add(n)
  }
  pump()
}
async function saveCheck(task: Extract<Maintenance, { action: 'checked' }>) {
  try {
    await (maintenance(task) ?? applyMaintenance(db, task))
  } catch (e) {
    logEvent('检测', '保存线路结果失败 · ' + reason(e))
  }
}
async function run(stream: NonNullable<ReturnType<typeof resolveLiveInfo>>, freeHost?: () => void) {
  const { id, url, name, line } = stream
  try {
    const info = { kind: '线路检测' as const, name, line }
    const r = await withMedia(info, () => probe(url, domesticChannel(stream)))
    running.delete(id)
    freeHost?.()
    freeHost = undefined
    hostErrors.delete(new URL(url).hostname)
    verifying.add(id)
    setTimeout(pump, 200)
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(60000, Math.max(12000, r.window.target * 2200))),
    )
    await withMedia(info, () => checkProgress(r))
    await saveCheck({
      action: 'checked',
      id,
      url,
      values: [Date.now(), r.width, r.height, r.codec, r.elapsed, '', Number(r.hdr), 1, 1],
    })
  } catch (e) {
    await saveCheck({
      action: 'checked',
      id,
      url,
      values: [Date.now(), null, null, null, null, reason(e), 0, 0, 0],
    })
    if (/无公网地址|EAI_AGAIN|UND_ERR_CONNECT/.test(reason(e))) noteHost(url)
  } finally {
    freeHost?.()
    running.delete(id)
    verifying.delete(id)
    setTimeout(pump, 200)
  }
}
const hostErrors = new Map<string, { count: number; until: number }>()
const busyHosts = new Map<string, number>()
function noteHost(url: string) {
  const key = new URL(url).hostname
  const count = (hostErrors.get(key)?.count || 0) + 1
  hostErrors.set(key, { count, until: count >= 3 ? Date.now() + Math.min(60000, 5000 * count) : 0 })
}
let retryPump: NodeJS.Timeout | undefined
function pump() {
  clearTimeout(retryPump)
  const cap = [6, 2, 1][pressure()]
  const trials = queued.size
  for (let i = 0; i < trials && queued.size && running.size < cap; i++) {
    const id = queued.values().next().value!
    queued.delete(id)
    const stream = resolveLiveInfo(id)
    if (!stream) continue
    const host = new URL(stream.url).hostname
    if ((busyHosts.get(host) || 0) >= 2 || (hostErrors.get(host)?.until || 0) > Date.now()) {
      queued.add(id)
      continue
    }
    running.add(id)
    busyHosts.set(host, (busyHosts.get(host) || 0) + 1)
    void run(stream, () => {
      const remaining = (busyHosts.get(host) || 1) - 1
      if (!remaining) busyHosts.delete(host)
      else busyHosts.set(host, remaining)
    })
  }
  if (queued.size && running.size < cap) retryPump = setTimeout(pump, 2000).unref()
}
export function status() {
  return {
    updating: [
      ...new Set([
        ...updating,
        ...db
          .prepare('SELECT source FROM vod_changes')
          .all()
          .map((x) => Number(x.source)),
      ]),
    ],
    pending: queued.size + running.size + verifying.size,
    running: [...running, ...verifying],
  }
}
type Slot = { start: number; end: number; title: string; name: string; tvg: string }
let listing:
  | { at: number; byName: Map<string, Slot[]>; byId: Map<string, Slot[]>; channels: Map<string, Set<string>> }
  | undefined
export function invalidateGuide() {
  listing = undefined
}
function listings() {
  const now = Date.now()
  if (listing && now - listing.at < 30000) return listing
  const byName = new Map<string, Slot[]>(),
    byId = new Map<string, Slot[]>(),
    channels = new Map<string, Set<string>>()
  const rows = db
    .prepare(
      `SELECT p.name,p.tvg,p.start,p.end,p.title FROM programs p JOIN sources o ON p.source=o.id
  WHERE o.enabled=1 AND end>? ORDER BY o.id,start`,
    )
    .all(now - 86400000) as unknown as Slot[]
  for (const p of rows) {
    const name = cleanChannel(p.name)
    if (!byName.has(name)) byName.set(name, [])
    byName.get(name)!.push(p)
    if (!p.tvg) continue
    if (!byId.has(p.tvg)) byId.set(p.tvg, [])
    byId.get(p.tvg)!.push(p)
  }
  for (const r of db
    .prepare(
      "SELECT DISTINCT name,tvg FROM entries e JOIN sources o ON o.id=e.source WHERE enabled=1 AND tvg<>'' ORDER BY o.id",
    )
    .all()) {
    const name = cleanChannel(String(r.name))
    if (!channels.has(name)) channels.set(name, new Set())
    channels.get(name)!.add(String(r.tvg))
  }
  listing = { at: now, byName, byId, channels }
  return listing
}
function schedule(name: string) {
  const { byName, byId, channels } = listings()
  const matched = [...(channels.get(name) || [])].flatMap((id) => byId.get(id) || [])
  return matched.concat(byName.get(name) || [])
}
export function guide(name: string) {
  return mergeSchedule(schedule(cleanChannel(name)).slice(0, 600))
    .slice(0, 80)
    .map(({ start, end, title }) => ({ start, end, title }))
}
type Row = Line & { hasLogo: number; failures: number }
export function catalog() {
  const rows = db
    .prepare(
      "SELECT e.name,e.category,e.tvg,o.title AS source,o.id AS sourceId,s.id,s.width,s.height,s.codec,s.hdr,s.elapsed,s.checked,s.error,s.attempts,s.successes,s.failures,s.logo<>'' AS hasLogo" +
        active +
        ' ORDER BY o.id,s.id',
    )
    .all() as unknown as Row[]
  const now = Date.now()
  const seen = new Set()
  return rows
    .filter((r) => !seen.has(r.id) && seen.add(r.id))
    .map((r) => {
      const name = cleanChannel(String(r.name))
      const p = schedule(name).find((p) => p.start <= now && p.end > now)
      return {
        ...r,
        name,
        program: p && { start: p.start, end: p.end, title: p.title },
        health: history('l' + r.id),
        logo: r.hasLogo ? '/api/logos/' + r.id : undefined,
        isolated: Number(r.failures) >= 6,
        recheckAt: r.checked + recheckDelay(r.error, r.failures, frequent(r.id)),
      }
    })
}
export function streamLogo(id: number) {
  return db.prepare('SELECT s.logo' + active + ' AND s.id=?').get(id)?.logo as string | undefined
}
