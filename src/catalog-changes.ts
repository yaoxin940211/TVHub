import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

// The job and the visibility change commit together. Ordinary SQL edits
// still rebuild synchronously. Managed changes yield between short batches
// so progress, viewer sessions and live checks can keep writing to SQLite.
export function initChanges(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vod_changes'").get()) return
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`CREATE TABLE vod_changes(
     source INTEGER PRIMARY KEY REFERENCES sources ON DELETE CASCADE,
     action TEXT NOT NULL, cursor TEXT NOT NULL DEFAULT '', processed INTEGER DEFAULT 0);
     DROP TRIGGER IF EXISTS card_toggle;
     CREATE TRIGGER card_toggle AFTER UPDATE OF enabled ON sources
     WHEN new.kind='vod' AND new.enabled<>old.enabled AND NOT EXISTS(SELECT 1 FROM vod_changes WHERE source=new.id)
     BEGIN
       DELETE FROM vod_titles WHERE film IN (SELECT film FROM vod WHERE source=new.id);
       INSERT INTO vod_titles SELECT * FROM vod_cards WHERE film IN (SELECT film FROM vod WHERE source=new.id);
     END;
     COMMIT;`)
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}
const running = new WeakMap<DatabaseSync, Set<number>>()

async function rebuild(db: DatabaseSync, id: number, pressure: () => number) {
  const job = db.prepare('SELECT cursor FROM vod_changes WHERE source=?').get(id)!
  // Group adjacent film keys before taking a write lock. In a large catalog
  // this both deduplicates the work and keeps neighboring index pages hot.
  const keys = db
    .prepare('SELECT DISTINCT film FROM vod WHERE source=? AND film>? ORDER BY film')
    .all(id, job.cursor)
  const card = db.prepare('SELECT * FROM vod_cards WHERE film=?')
  const remove = db.prepare('DELETE FROM vod_titles WHERE film=?')
  const insert = db.prepare('INSERT OR REPLACE INTO vod_titles VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
  const edit = db.prepare(`UPDATE vod_titles SET sources=?,searchable=?,adult=? WHERE film=? AND
 (name,category,year,area,region,genre,remark,updated) IS (?,?,?,?,?,?,?,?)`)
  const advance = db.prepare('UPDATE vod_changes SET cursor=?,processed=processed+? WHERE source=?')
  let offset = 0
  while (offset < keys.length) {
    const busy = pressure()
    const rows = keys.slice(offset, offset + (busy ? 80 : 256))
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const { film } of rows) {
        const v = card.get(film)
        if (!v) remove.run(film)
        else if (
          !edit.run(
            v.sources,
            v.searchable,
            v.adult,
            film,
            v.name,
            v.category,
            v.year,
            v.area,
            v.region,
            v.genre,
            v.remark,
            v.updated,
          ).changes
        )
          insert.run(
            film,
            v.name,
            v.category,
            v.year,
            v.area,
            v.region,
            v.genre,
            v.remark,
            v.sources,
            v.searchable,
            v.updated,
            v.adult,
          )
      }
      advance.run(rows.at(-1)!.film, rows.length, id)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    offset += rows.length
    await delay(busy ? 10 : 5)
  }
  db.prepare('DELETE FROM vod_changes WHERE source=?').run(id)
}
async function removeSource(db: DatabaseSync, id: number, pressure: () => number) {
  const remove = db.prepare('DELETE FROM vod WHERE rowid IN (SELECT rowid FROM vod WHERE source=? LIMIT ?)')
  const archive = db.prepare(
    'DELETE FROM vod_archive WHERE rowid IN (SELECT rowid FROM vod_archive WHERE source=? LIMIT ?)',
  )
  const advance = db.prepare('UPDATE vod_changes SET processed=processed+? WHERE source=?')
  for (;;) {
    const busy = pressure(),
      limit = busy ? 40 : 160
    db.exec('BEGIN IMMEDIATE')
    try {
      const { changes } = remove.run(id, limit)
      if (changes) advance.run(changes, id)
      else if (!archive.run(id, limit).changes) {
        db.prepare('DELETE FROM sources WHERE id=?').run(id)
        db.exec('COMMIT')
        return
      }
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    await delay(busy ? 10 : 5)
  }
}
export async function changeSource(
  db: DatabaseSync,
  id: number,
  action: 'toggle' | 'remove' | 'resume',
  pressure = () => 0,
) {
  let ids = running.get(db)
  if (!ids) {
    ids = new Set()
    running.set(db, ids)
  }
  if (ids.has(id)) throw Error('正在更新此来源，请稍后重试')
  const source = db.prepare('SELECT kind FROM sources WHERE id=?').get(id)
  if (!source) return 0
  if (source.kind !== 'vod') {
    const sql =
      action === 'remove'
        ? 'DELETE FROM sources WHERE id=?'
        : 'UPDATE sources SET enabled=1-enabled WHERE id=?'
    return Number(db.prepare(sql).run(id).changes)
  }
  ids.add(id)
  try {
    const pending = db.prepare('SELECT action FROM vod_changes WHERE source=?').get(id)
    if (!pending && action === 'resume') return 0
    if (!pending) {
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('INSERT INTO vod_changes(source,action) VALUES(?,?)').run(id, action)
        db.prepare(
          action === 'remove'
            ? 'UPDATE sources SET enabled=0 WHERE id=?'
            : 'UPDATE sources SET enabled=1-enabled WHERE id=?',
        ).run(id)
        db.exec('COMMIT')
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    } else if (action !== 'resume' && action !== pending.action)
      throw Error('上次来源变更尚未结束，请先完成该任务')
    if ((pending?.action || action) === 'remove') await removeSource(db, id, pressure)
    else await rebuild(db, id, pressure)
    return 1
  } finally {
    ids.delete(id)
  }
}
export async function resumeChanges(db: DatabaseSync, pressure = () => 0) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vod_changes'").get()) return
  for (const r of db.prepare('SELECT source FROM vod_changes').all()) {
    await changeSource(db, Number(r.source), 'resume', pressure)
  }
}
