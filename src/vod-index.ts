import { initChanges } from './catalog-changes.ts'
import type { DatabaseSync } from 'node:sqlite'

// Keep list/search reads away from the large episode and description fields.
// A film is visible as long as at least one of its providers is enabled.
export function initVodIndex(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vod_titles'").get())
    return initChanges(db)
  const rebuild = (key: string) => `
    DELETE FROM vod_titles WHERE film=${key};
    INSERT INTO vod_titles SELECT * FROM vod_cards WHERE film=${key};`
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
      CREATE VIEW vod_cards AS SELECT v.film, v.name, v.category, v.year, v.area,
        replace(v.area,'中国','') AS region, v.genre,v.remark,
        count(distinct v.source) AS sources,lower(group_concat(v.name||' '||v.actors||' '||v.director,' ')) AS searchable,
        max(v.updated) AS updated
      FROM vod v JOIN sources s ON s.id=v.source WHERE s.enabled=1 GROUP BY v.film;

      CREATE TABLE vod_titles(
        film TEXT PRIMARY KEY,name TEXT,category TEXT,year TEXT,area TEXT,region TEXT,genre TEXT,remark TEXT,
        sources INTEGER,searchable TEXT,updated TEXT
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
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  initChanges(db)
}
