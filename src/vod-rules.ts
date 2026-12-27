import type { DatabaseSync } from 'node:sqlite'
import {
  cleanWords,
  maxWordLength,
  maxWords,
  pageSize,
  type CatalogRule,
  type RuleSettings,
  type RulePage,
  type RuleSearch,
} from './shared/vod-rules.ts'

// Keep the same literal match for the preview, card refresh, and subsequent imports.
const fields =
  "lower(coalesce(v.name,'')||char(10)||coalesce(v.category,'')||char(10)||coalesce(v.genre,'')||char(10)||coalesce(v.remark,''))"
// Batch scans fold the fields once per record, even for a long keyword list.
function matchingFilms(db: DatabaseSync, words: string[]) {
  db.function('matches_rules', (text) =>
    Number(typeof text === 'string' && words.some((w) => text.includes(w))),
  )
  return `SELECT DISTINCT v.film FROM vod v INDEXED BY vod_rule_fields WHERE matches_rules(${fields})`
}

export function initRules(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='vod_keywords'").get()) return
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
 ALTER TABLE vod_settings ADD COLUMN rules_version INTEGER NOT NULL DEFAULT 0;
 CREATE TABLE vod_source_rules(source INTEGER PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE, visible INTEGER NOT NULL CHECK(visible IN (0,1)));
 CREATE TABLE vod_film_rules(film TEXT PRIMARY KEY, visible INTEGER NOT NULL CHECK(visible IN (0,1)),name TEXT,year TEXT,category TEXT);
 CREATE TABLE vod_keywords(word TEXT PRIMARY KEY NOT NULL);
 CREATE INDEX vod_rule_fields ON vod(name,film,year,category,genre,remark);
 DROP VIEW vod_visible;
 CREATE VIEW vod_visible AS SELECT v.* FROM vod v WHERE coalesce(
 (SELECT visible FROM vod_film_rules f WHERE f.film=v.film),
 (SELECT visible FROM vod_source_rules s WHERE s.source=v.source),
 CASE WHEN EXISTS(SELECT 1 FROM vod_keywords k WHERE instr(${fields},k.word)>0) THEN 0
 ELSE v.adult=0 OR (SELECT show_adult FROM vod_settings WHERE id=1)=1 END
 )=1;
 -- Bind a single film inside the aggregate view. An IN subquery can scan the whole catalog.
 CREATE VIEW vod_refresh AS SELECT film FROM vod_titles WHERE 0;
 CREATE TRIGGER refresh_one INSTEAD OF INSERT ON vod_refresh BEGIN
   DELETE FROM vod_titles WHERE film=new.film;
   INSERT INTO vod_titles SELECT * FROM vod_cards WHERE film=new.film;
 END;
 DROP TRIGGER IF EXISTS card_visibility;
 CREATE TRIGGER card_visibility AFTER UPDATE OF show_adult ON vod_settings
 WHEN new.show_adult<>old.show_adult BEGIN
   INSERT INTO vod_refresh SELECT DISTINCT film FROM vod WHERE adult=1;
 END;
 COMMIT;`)
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function parseRule(value: unknown): CatalogRule {
  if (!value || typeof value !== 'object') throw Error('请指定过滤规则')
  const { kind, mode, source, film, words } = value as Record<string, unknown>
  if (kind === 'keywords') {
    if (
      !Array.isArray(words) ||
      words.length > 500 ||
      words.some((x) => typeof x !== 'string' || /[\u0000\r\n]/.test(x))
    )
      throw Error('请每行填写一个关键词')
    const list = cleanWords(words)
    if (list.length > maxWords || list.some((x) => x.length > maxWordLength))
      throw Error(`最多 ${maxWords} 个关键词，每个不超过 ${maxWordLength} 个字符`)
    return { kind, words: list }
  }
  if (mode !== 'auto' && mode !== 'hide' && mode !== 'show') throw Error('无效的过滤方式')
  if (kind === 'source' && typeof source === 'number' && Number.isSafeInteger(source) && source > 0)
    return { kind, mode, source }
  if (kind === 'film' && typeof film === 'string' && /^[a-f0-9]{24}$/.test(film)) return { kind, mode, film }
  throw Error('无效的片源或影片')
}

export function readRules(db: DatabaseSync): RuleSettings {
  const sources: RuleSettings['sources'] = db
    .prepare('SELECT source,visible FROM vod_source_rules')
    .all()
    .map((x) => ({ source: Number(x.source), mode: x.visible ? 'show' : 'hide' }))
  const words = db
    .prepare('SELECT word FROM vod_keywords ORDER BY rowid')
    .all()
    .map((x) => String(x.word))
  return { sources, words }
}

export function findFilms(db: DatabaseSync, { q, page }: RuleSearch): RulePage {
  // Search raw metadata so an administrator can correct a false positive without showing it to viewers.
  const sql = q
    ? `SELECT v.film,v.name,v.year,v.category,f.visible AS override FROM vod v INDEXED BY vod_rule_fields
 LEFT JOIN vod_film_rules f ON f.film=v.film WHERE instr(lower(v.name),lower(?))
 GROUP BY v.film ORDER BY (v.name=?) DESC,v.name,v.year DESC,v.film`
    : 'SELECT film,name,year,category,visible AS override FROM vod_film_rules ORDER BY rowid DESC'
  const rows = db
    .prepare(
      `SELECT a.*,EXISTS(SELECT 1 FROM vod_titles t WHERE t.film=a.film) AS listed
 FROM (${sql} LIMIT ? OFFSET ?) a`,
    )
    .all(...(q ? [q, q] : []), pageSize + 1, (page - 1) * pageSize)
  const explain = db.prepare(`SELECT DISTINCT s.title AS source, s.enabled, r.visible, v.adult,
    (SELECT word FROM vod_keywords k WHERE instr(${fields}, k.word)>0 ORDER BY k.rowid LIMIT 1) AS keyword
    FROM vod v JOIN sources s ON s.id=v.source
    LEFT JOIN vod_source_rules r ON r.source=v.source
    WHERE v.film=? ORDER BY s.enabled DESC,s.id`)
  const showAdult = db.prepare('SELECT show_adult FROM vod_settings WHERE id=1').get()?.show_adult === 1
  function reasons(film: string, override: unknown) {
    return explain.all(film).map((row) => {
      let reason = '正常显示'
      if (!row.enabled) reason = '片源已停用'
      else if (override !== null) reason = override ? '单片例外显示' : '单片例外隐藏'
      else if (row.visible !== null) reason = row.visible ? '片源白名单放行' : '片源黑名单屏蔽'
      else if (row.keyword) reason = '关键词“' + row.keyword + '”屏蔽'
      else if (row.adult) reason = showAdult ? '已允许显示成人影片' : '自动识别为成人影片，已隐藏'
      return { source: String(row.source), reason }
    })
  }
  return {
    more: rows.length > pageSize,
    items: rows.slice(0, pageSize).map((x) => ({
      film: String(x.film),
      name: String(x.name),
      year: String(x.year || ''),
      category: String(x.category || ''),
      visible: !!x.listed,
      reasons: reasons(String(x.film), x.override),
      mode: x.override === null ? 'auto' : x.override ? 'show' : 'hide',
    })),
  }
}

export function previewWords(db: DatabaseSync, words: string[]) {
  if (!words.length) return 0
  return Number(db.prepare(`SELECT count(*) AS n FROM (${matchingFilms(db, words)})`).get()?.n)
}

// Run on the maintenance worker. A single commit changes direct links, list cards and FTS dirty flags together.
export function applyRule(db: DatabaseSync, rule: CatalogRule) {
  db.exec('BEGIN IMMEDIATE')
  try {
    if (rule.kind === 'source') {
      const { source, mode } = rule
      if (!db.prepare("SELECT 1 FROM sources WHERE id=? AND kind='vod'").get(source))
        throw Error('点播源不存在')
      if (mode === 'auto') db.prepare('DELETE FROM vod_source_rules WHERE source=?').run(source)
      else
        db.prepare('INSERT OR REPLACE INTO vod_source_rules(source,visible) VALUES(?,?)').run(
          source,
          Number(mode === 'show'),
        )
      db.prepare('INSERT INTO vod_refresh SELECT DISTINCT film FROM vod WHERE source=?').run(source)
    } else if (rule.kind === 'film') {
      const { film, mode } = rule
      if (mode === 'auto') db.prepare('DELETE FROM vod_film_rules WHERE film=?').run(film)
      else if (
        !db
          .prepare(
            `INSERT OR REPLACE INTO vod_film_rules(film,visible,name,year,category)
 SELECT film,?,name,year,category FROM vod WHERE film=? LIMIT 1`,
          )
          .run(Number(mode === 'show'), film).changes
      )
        throw Error('片库中找不到这部影片')
      db.prepare('INSERT INTO vod_refresh VALUES(?)').run(film)
    } else {
      const old = readRules(db).words
      const changed = [
        ...old.filter((x) => !rule.words.includes(x)),
        ...rule.words.filter((x) => !old.includes(x)),
      ]
      db.exec('DELETE FROM vod_keywords')
      const add = db.prepare('INSERT INTO vod_keywords VALUES(?)')
      for (const word of rule.words) add.run(word)
      if (changed.length) db.exec(`INSERT INTO vod_refresh ${matchingFilms(db, changed)}`)
    }
    db.exec('UPDATE vod_settings SET rules_version=rules_version+1 WHERE id=1; COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
