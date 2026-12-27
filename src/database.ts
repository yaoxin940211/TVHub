import { DatabaseSync } from 'node:sqlite'
import { dirname } from 'node:path'
import { mkdirSync } from 'node:fs'
import { initVod } from './vod.ts'
import { initVodIndex } from './vod-index.ts'

export function insertSource(
  db: DatabaseSync,
  title: string,
  kind: string,
  address: string,
  category = '其他',
) {
  return Number(
    db
      .prepare('INSERT INTO sources(title,kind,address,category) VALUES(?,?,?,?)')
      .run(title, kind, address, category).lastInsertRowid,
  )
}

// Open explicitly so imports, diagnostics and unit tests never create a household database.
export function openDatabase(file: string, { defaults = true } = {}) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  try {
    migrate(db, defaults)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function migrate(db: DatabaseSync, defaults: boolean) {
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000; PRAGMA cache_size=-98304;',
  )
  db.exec(`
  CREATE TABLE IF NOT EXISTS sources(
   id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, kind TEXT, address TEXT, category TEXT,
   enabled INTEGER DEFAULT 1, updated INTEGER DEFAULT 0, error TEXT DEFAULT '', count INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS stores(
   id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, address TEXT UNIQUE NOT NULL,
   enabled INTEGER DEFAULT 1, updated INTEGER DEFAULT 0, added INTEGER DEFAULT 0, message TEXT DEFAULT '');
  CREATE TABLE IF NOT EXISTS store_entries(
   store INTEGER REFERENCES stores ON DELETE CASCADE, source INTEGER REFERENCES sources ON DELETE SET NULL,
   kind TEXT NOT NULL, source_key TEXT NOT NULL, PRIMARY KEY(store,source_key));
  CREATE INDEX IF NOT EXISTS store_source ON store_entries(source);
  CREATE TABLE IF NOT EXISTS guide_suggestions(
   source INTEGER REFERENCES sources ON DELETE CASCADE,address TEXT,PRIMARY KEY(source,address));
  CREATE TABLE IF NOT EXISTS streams(
   id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT UNIQUE, checked INTEGER DEFAULT 0,
   width INTEGER, height INTEGER, codec TEXT, elapsed INTEGER, error TEXT DEFAULT '',
   successes INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS entries(
   source INTEGER REFERENCES sources ON DELETE CASCADE, stream INTEGER REFERENCES streams ON DELETE CASCADE,
   name TEXT, category TEXT, tvg TEXT, PRIMARY KEY(source,stream));
  CREATE TABLE IF NOT EXISTS programs(
   source INTEGER REFERENCES sources ON DELETE CASCADE, tvg TEXT,name TEXT,start INTEGER,end INTEGER,title TEXT);
  CREATE INDEX IF NOT EXISTS byname ON programs(name,end);
  CREATE INDEX IF NOT EXISTS bytvg ON programs(tvg,end);
  CREATE TABLE IF NOT EXISTS phone_settings(
   id INTEGER PRIMARY KEY CHECK(id=1), hours INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS phone_ready(
   id INTEGER PRIMARY KEY, owner TEXT NOT NULL, device TEXT NOT NULL, film TEXT NOT NULL,
   part TEXT NOT NULL, fingerprint TEXT NOT NULL, mode TEXT NOT NULL,
   folder TEXT, bytes INTEGER NOT NULL, expires INTEGER NOT NULL);
  `)
  const streamColumns = new Set(
    db
      .prepare('PRAGMA table_info(streams)')
      .all()
      .map((row) => row.name),
  )
  for (const [key, definition] of Object.entries({
    logo: "TEXT DEFAULT ''",
    hdr: 'INTEGER DEFAULT 0',
    failures: 'INTEGER DEFAULT 0',
  })) {
    if (!streamColumns.has(key)) db.exec('ALTER TABLE streams ADD COLUMN ' + key + ' ' + definition)
  }
  if (defaults && !db.prepare("SELECT 1 FROM sqlite_sequence WHERE name='sources'").get()) {
    db.exec('BEGIN')
    try {
      insertSource(
        db,
        'Guovin · 国内 IPv4',
        'list',
        'https://raw.githubusercontent.com/Guovin/iptv-api/gd/output/ipv4/result.m3u',
        '地方',
      )
      insertSource(db, 'iptv-org · 中国', 'list', 'https://iptv-org.github.io/iptv/countries/cn.m3u', '地方')
      insertSource(
        db,
        'iptv-org · 国际科教',
        'list',
        'https://iptv-org.github.io/iptv/categories/science.m3u',
        '国际',
      )
      insertSource(db, '51zmt · 电视节目单', 'epg', 'http://epg.51zmt.top:8000/e.xml')
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  initVod(db, defaults)
  initVodIndex(db)
  // Inspector v2 requires an advancing playlist as well as a decodable frame.
  if (db.prepare('PRAGMA user_version').get()?.user_version === 0) {
    db.exec(
      'UPDATE streams SET checked=0, width=NULL,height=NULL,codec=NULL,elapsed=NULL WHERE height IS NOT NULL; PRAGMA user_version=2;',
    )
  }
}
