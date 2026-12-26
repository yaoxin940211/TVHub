import type { DatabaseSync } from 'node:sqlite'

// Separate stable document IDs from vod_titles.rowid. The latter can change
// on every source refresh and VACUUM. Queue edits in the same transaction
// as the card update, so a crash or interruption never hides a new title.
export function initSearch(db: DatabaseSync) {
  db.exec(`CREATE INDEX IF NOT EXISTS titles_name ON vod_titles(name,year);
    CREATE INDEX IF NOT EXISTS titles_category_sources ON vod_titles(category,sources DESC,updated DESC,film);`)
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='vod_terms'").get()) return true
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`CREATE VIRTUAL TABLE vod_terms USING fts5(grams, tokenize='trigram case_sensitive 1',
        detail=none, content='', contentless_delete=1);
      CREATE TABLE vod_documents(id INTEGER PRIMARY KEY,film TEXT UNIQUE NOT NULL, dirty INTEGER DEFAULT 1);
      INSERT INTO vod_documents(film) SELECT film FROM vod_titles;
      CREATE INDEX dirty_documents ON vod_documents(dirty) WHERE dirty=1;
      CREATE TRIGGER index_card_insert AFTER INSERT ON vod_titles BEGIN
        INSERT INTO vod_documents(film) VALUES(new.film) ON CONFLICT(film) DO UPDATE SET dirty=1;
      END;
      CREATE TRIGGER index_card_update AFTER UPDATE OF searchable,film ON vod_titles BEGIN
        UPDATE vod_documents SET dirty=1 WHERE film=old.film;
        INSERT INTO vod_documents(film) VALUES(new.film) ON CONFLICT(film) DO UPDATE SET dirty=1;
      END;
      CREATE TRIGGER index_card_delete AFTER DELETE ON vod_titles BEGIN
        UPDATE vod_documents SET dirty=1 WHERE film=old.film;
      END;
      COMMIT;`)
    return true
  } catch (error) {
    db.exec('ROLLBACK')
    if (!/no such module: fts5|unrecognized option|no such tokenizer/.test(String(error))) throw error
    console.warn('SQLite 未启用 FTS5，使用后台字符串搜索')
    return false
  }
}

// Insert separators so a single Han character (" 三 ") and a pair
// ("三 体") are both searchable trigrams. The final instr check preserves
// the exact substring semantics, including punctuation and spaces.
export function searchTerms(text: string) {
  if (!text || text.includes('\0')) return ''
  const chars = Array.from(text.replace(/[A-Z]/g, (c) => c.toLowerCase()))
  const pairs = chars.length === 1 ? [' ' + chars[0] + ' '] : chars.slice(1).map((c, i) => chars[i] + ' ' + c)
  return [...new Set(pairs)].map((p) => '"' + p.replaceAll('"', '""') + '"').join(' AND ')
}

export function updateSearch(db: DatabaseSync, count = 128) {
  const pending = db.prepare('SELECT 1 FROM vod_documents WHERE dirty=1 LIMIT 1')
  if (!pending.get()) return 0
  db.exec('BEGIN IMMEDIATE')
  try {
    const rows = db
      .prepare(
        `SELECT d.id,t.searchable FROM vod_documents d
      LEFT JOIN vod_titles t ON t.film=d.film WHERE d.dirty=1 LIMIT ?`,
      )
      .all(count)
    const discard = db.prepare('DELETE FROM vod_terms WHERE rowid=?')
    const remove = db.prepare('DELETE FROM vod_documents WHERE id=?')
    const index = db.prepare('INSERT OR REPLACE INTO vod_terms(rowid,grams) VALUES(?,?)')
    const clean = db.prepare('UPDATE vod_documents SET dirty=0 WHERE id=?')
    for (const row of rows) {
      if (row.searchable == null) {
        discard.run(row.id)
        remove.run(row.id)
      } else {
        index.run(row.id, ' ' + Array.from(String(row.searchable)).join(' ') + ' ')
        clean.run(row.id)
      }
    }
    db.exec('COMMIT')
    return rows.length
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}
