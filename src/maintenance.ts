import { applyRule } from './vod-rules.ts'
import { changeSource } from './catalog-changes.ts'
import { guideSuggestions } from './subscriptions.ts'
import { gunzipSync } from 'node:zlib'
import type { DatabaseSync } from 'node:sqlite'
import type { Maintenance } from './catalog.ts'
import { parseGuide, parseList } from './parse.ts'
import { syncVod, type SyncProgress } from './vod.ts'

export function isPlaybackWrite(task: Maintenance) {
  return task.action === 'progress' || task.action === 'deleteProgress' || task.action === 'checked'
}

export async function applyMaintenance(
  db: DatabaseSync,
  task: Maintenance,
  pressure = () => 0,
  onPage?: (value: SyncProgress) => void,
) {
  const { id } = task
  if (task.action === 'rule') {
    applyRule(db, task.rule)
    return 1
  }
  if (task.action === 'adult') {
    return Number(
      db.prepare('UPDATE vod_settings SET show_adult=? WHERE id=1').run(Number(task.show)).changes,
    )
  }
  if (task.action === 'deleteProgress') {
    return Number(
      db.prepare('DELETE FROM viewer_progress WHERE viewer=? AND film=?').run(task.viewer, task.film).changes,
    )
  }
  if (task.action === 'progress') {
    return Number(
      db.prepare('INSERT OR REPLACE INTO viewer_progress VALUES(?,?,?,?,?,?,?,?,?)').run(...task.values)
        .changes,
    )
  }
  if (task.action === 'checked') {
    return Number(
      db
        .prepare(
          'UPDATE streams SET checked=?,width=?,height=?,codec=?,elapsed=?,error=?,hdr=?,successes=successes+?,failures=CASE WHEN ?=1 THEN 0 ELSE failures+1 END,attempts=attempts+1 WHERE id=? AND url=?',
        )
        .run(...task.values, id, task.url).changes,
    )
  }
  if (task.action === 'sync') {
    await syncVod(db, id, task.address, task.keyword, undefined, pressure, onPage)
    return 0
  }
  if (task.action === 'remove' || task.action === 'toggle') {
    return changeSource(db, id, task.action, pressure)
  }
  if (task.action !== 'live') throw Error('无效的片库操作')
  const bytes = Buffer.from(task.data.buffer, task.data.byteOffset, task.data.byteLength)
  const text = (
    bytes[0] === 31 && bytes[1] === 139 ? gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 }) : bytes
  ).toString()
  const programs = task.guide ? parseGuide(text) : undefined
  const rows = !task.guide ? parseList(text, task.base, task.group) : undefined
  db.exec('BEGIN IMMEDIATE')
  try {
    if (!db.prepare('SELECT 1 FROM sources WHERE id=? AND enabled=1').get(id)) throw Error('来源已停用')
    let added = 0,
      changed = 0,
      removed = 0
    if (programs) {
      const previous = new Map<string, string>()
      for (const p of db.prepare('SELECT * FROM programs WHERE source=?').iterate(id)) {
        previous.set(p.tvg + '-' + p.start, p.name + '|' + p.end + '|' + p.title)
      }
      for (const p of programs) {
        const key = p.id + '-' + p.start
        const prior = previous.get(key)
        if (!prior) added++
        else if (prior !== p.name + '|' + p.end + '|' + p.title) changed++
        previous.delete(key)
      }
      removed = previous.size
      db.prepare('DELETE FROM programs WHERE source=?').run(id)
      const insert = db.prepare('INSERT INTO programs VALUES(?,?,?,?,?,?)')
      for (const p of programs) insert.run(id, p.id, p.name, p.start, p.end, p.title)
    }
    if (rows) {
      const previous = new Map(
        db
          .prepare(
            'SELECT s.url,e.name,e.category,e.tvg FROM entries e JOIN streams s ON e.stream=s.id WHERE e.source=?',
          )
          .all(id)
          .map((r) => [String(r.url), r]),
      )
      for (const r of rows) {
        const prior = previous.get(r.url)
        if (!prior) added++
        else if (prior.name !== r.name || prior.category !== r.group || prior.tvg !== r.tvg) changed++
        previous.delete(r.url)
      }
      removed = previous.size
      db.prepare('DELETE FROM guide_suggestions WHERE source=?').run(id)
      const suggest = db.prepare('INSERT OR IGNORE INTO guide_suggestions VALUES(?,?)')
      for (const address of guideSuggestions(text)) suggest.run(id, address)
      db.prepare('DELETE FROM entries WHERE source=?').run(id)
      const create = db.prepare(
        "INSERT INTO streams(url,logo) VALUES(?,?) ON CONFLICT(url) DO UPDATE SET logo=excluded.logo WHERE excluded.logo<>''",
      )
      const add = db.prepare('INSERT INTO entries SELECT ?,id,?,?,? FROM streams WHERE url=?')
      for (const x of rows) {
        create.run(x.url, x.logo)
        add.run(id, x.name, x.group, x.tvg, x.url)
      }
      db.exec('DELETE FROM streams WHERE id NOT IN (SELECT stream FROM entries)')
    }
    const count = programs?.length || rows?.length || 0
    db.prepare("UPDATE sources SET updated=?,count=?,error='' WHERE id=?").run(Date.now(), count, id)
    db.exec('COMMIT')
    onPage?.({ added, changed, removed, bytes: 0 })
    return count
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}
