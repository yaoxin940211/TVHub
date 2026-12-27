import { initRules } from './vod-rules.ts'
import { isAdult } from './adult.ts'
import { initChanges } from './catalog-changes.ts'
import type { DatabaseSync } from 'node:sqlite'

// Keep list/search reads away from the large episode and description fields.
// A film is visible as long as at least one of its providers is enabled.
export function initVodIndex(db: DatabaseSync) {
  const settings = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vod_settings'").get()
  const classified = db.prepare("SELECT 1 FROM pragma_table_info('vod_titles') WHERE name='adult'").get()
  if (settings && classified) {
    initRules(db)
    return initChanges(db)
  }
  const existing = db.prepare("SELECT 1 FROM sqlite_master WHERE name='vod_titles'").get()
  const rebuild = (key: string) => `
    DELETE FROM vod_titles WHERE film=${key};
    INSERT INTO vod_titles SELECT * FROM vod_cards WHERE film=${key};`
  db.exec('BEGIN IMMEDIATE')
  try {
    if (!settings)
      db.exec(`
      CREATE TABLE vod_settings(id INTEGER PRIMARY KEY CHECK(id=1), show_adult INTEGER NOT NULL CHECK(show_adult IN (0,1)));
      INSERT INTO vod_settings VALUES(1,0);
      CREATE INDEX vod_adult_films ON vod(film) WHERE adult=1;
      CREATE VIEW vod_visible AS SELECT * FROM vod WHERE adult=0 OR (SELECT show_adult FROM vod_settings WHERE id=1)=1;
    `)
    if (existing && !classified) db.exec('ALTER TABLE vod_titles ADD COLUMN adult INTEGER NOT NULL DEFAULT 0')
    // Keep the playback category and stable film ID. A visible adult route keeps the merged title off the general shelf.
    db.exec(`
      DROP VIEW IF EXISTS vod_cards;
      CREATE VIEW vod_cards AS SELECT v.film, v.name, v.category, v.year, v.area,
        replace(v.area,'中国','') AS region, v.genre,v.remark,
        count(distinct v.source) AS sources,lower(group_concat(v.name||' '||v.actors||' '||v.director,' ')) AS searchable,
        max(v.updated) AS updated, sum(v.adult)>0 AS adult
      FROM vod_visible v JOIN sources s ON s.id=v.source WHERE s.enabled=1 GROUP BY v.film;
    `)
    // Existing card triggers also update FTS dirty flags for reclassified records.
    if (!settings && db.prepare('SELECT 1 FROM vod LIMIT 1').get()) {
      db.function('is_adult', (source, name, genre, remark) =>
        Number(isAdult(String(source), String(name), String(genre), String(remark))),
      )
      db.exec(`UPDATE vod SET adult=1 WHERE adult=0 AND is_adult(
        (SELECT title FROM sources WHERE id=vod.source),name,genre,remark)`)
    }
    if (!existing)
      db.exec(`
      CREATE TABLE vod_titles(
        film TEXT PRIMARY KEY,name TEXT,category TEXT,year TEXT,area TEXT,region TEXT,genre TEXT,remark TEXT,
        sources INTEGER,searchable TEXT,updated TEXT,adult INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO vod_titles SELECT * FROM vod_cards;
      CREATE INDEX titles_latest ON vod_titles(updated DESC,film);
      CREATE INDEX titles_multi ON vod_titles(sources DESC,updated DESC,film);
      CREATE INDEX titles_category ON vod_titles(category,updated DESC,film);
      CREATE INDEX titles_year ON vod_titles(year);
      CREATE INDEX titles_region ON vod_titles(region);

      CREATE TRIGGER card_add AFTER INSERT ON vod BEGIN ${rebuild('new.film')} END;
      CREATE TRIGGER card_update AFTER UPDATE ON vod BEGIN ${rebuild('new.film')} END;
      CREATE TRIGGER card_rename AFTER UPDATE OF film ON vod WHEN new.film<>old.film
        BEGIN ${rebuild('old.film')} END;
      CREATE TRIGGER card_delete AFTER DELETE ON vod BEGIN ${rebuild('old.film')} END;
    `)
    else
      db.exec(`UPDATE vod_titles SET adult=1 WHERE film IN (
      SELECT v.film FROM vod_visible v JOIN sources s ON s.id=v.source WHERE v.adult=1 AND s.enabled=1
    )`)
    db.exec('CREATE INDEX IF NOT EXISTS titles_adult ON vod_titles(updated DESC,film) WHERE adult=1')
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  initRules(db)
  initChanges(db)
}
