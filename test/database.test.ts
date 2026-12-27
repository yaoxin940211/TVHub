import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../src/database.ts'
import { temporaryDirectory } from './helpers/workspace.ts'
import { seedLibrary } from './helpers/seed.ts'
import { reader } from '../src/catalog-query.ts'

test('导入应用、鉴权和片库不会创建目录或打开数据库', async (t) => {
  // A loader may spawn its own long-lived helper. Use a child so even on Windows
  // all handles to the temporary cwd have been released before cleanup.
  const cwd = temporaryDirectory(t)
  const app = new URL('../src/app.ts', import.meta.url).href
  const library = new URL('../src/library.ts', import.meta.url).href
  execFileSync(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      '--input-type=module',
      '-e',
      `import assert from 'node:assert/strict'
    await import(${JSON.stringify(app)})
    assert.equal((await import(${JSON.stringify(library)})).db,undefined)`,
    ],
    { cwd, windowsHide: true, timeout: 20000 },
  )
  assert.deepEqual(readdirSync(cwd), [])
})

test('内存库可离线注入直播、节目单和点播数据，不含内置订阅', async () => {
  const db = openDatabase(':memory:', { defaults: false })
  try {
    assert.deepEqual(db.prepare('SELECT * FROM sources').all(), [])
    await seedLibrary(db)
    assert.equal(db.prepare('SELECT count(*) n FROM streams').get()?.n, 4)
    assert.equal(db.prepare('SELECT title FROM programs').get()?.title, '沿海漫步')
    assert.equal(reader(db).web({ q: '星海' }).items[0].name, '星海列车')
  } finally {
    db.close()
  }
})

// Recreate the previous title schema without relying on the current aggregate definition.
function removeTabIndex(db: DatabaseSync, view: 'vod' | 'vod_visible') {
  db.exec(`DROP VIEW vod_cards;
    CREATE VIEW vod_cards AS SELECT v.film, v.name, v.category, v.year, v.area,
      replace(v.area,'中国','') AS region, v.genre,v.remark,
      count(distinct v.source) AS sources,lower(group_concat(v.name||' '||v.actors||' '||v.director,' ')) AS searchable,
      max(v.updated) AS updated
    FROM ${view} v JOIN sources s ON s.id=v.source WHERE s.enabled=1 GROUP BY v.film;
    DROP INDEX titles_adult;
    ALTER TABLE vod_titles DROP COLUMN adult;`)
}

test('已有过滤规则的片库升级后，放行的成人影片只进入里番', (t) => {
  const path = join(temporaryDirectory(t), 'rules.db')
  const db = openDatabase(path)
  try {
    db.exec(`INSERT INTO vod_film_rules(film,visible) VALUES('a',1);
      INSERT INTO vod(source,remote,film,name,category,adult)
      SELECT id,'1','a','分级样片','电影',1 FROM sources WHERE title='非凡';`)
    removeTabIndex(db, 'vod_visible')
  } finally {
    db.close()
  }
  const next = openDatabase(path)
  try {
    const r = reader(next)
    assert.equal(r.web({}).total, 0)
    assert.equal(r.web({}).adultTab, true)
    assert.equal(r.web({ category: '里番' }).items[0].film, 'a')
    next.exec(
      'UPDATE vod_settings SET show_adult=1; DELETE FROM vod_film_rules; UPDATE vod_settings SET show_adult=0',
    )
    assert.equal(r.web({}).adultTab, false)
    assert.equal(r.web({ category: '里番' }).total, 0)
  } finally {
    next.close()
  }
})

test('旧库升级按来源和标签隐藏成人影片，保留删除记录和重启后的选择', (t) => {
  const path = join(temporaryDirectory(t), 'old.db')
  const old = openDatabase(path)
  try {
    const source = old.prepare("SELECT id FROM sources WHERE title='光速'").get()!.id
    old.prepare("UPDATE sources SET title='精品 | 采集' WHERE id=?").run(source)
    removeTabIndex(old, 'vod')
    old.exec(`DELETE FROM sources WHERE title='魔都';
    DROP VIEW vod_refresh;
    DROP TABLE vod_source_rules;
    DROP TABLE vod_film_rules;
    DROP TABLE vod_keywords;
    DROP INDEX vod_rule_fields;
    DROP TRIGGER card_visibility;
    DROP TABLE vod_settings;
    DROP VIEW vod_visible;
    DROP INDEX vod_adult_films;
    ALTER TABLE vod DROP COLUMN adult;`)
    old
      .prepare(
        "INSERT INTO vod(source,remote,film,name,category,genre,remark) VALUES(?,'1','a','旧片目','动漫','卡通动漫','')",
      )
      .run(source)
    old.exec(
      "INSERT INTO vod(source,remote,film,name,category,genre,remark) SELECT id,'2','b','旧标签','电影','剧情,18禁','' FROM sources WHERE title='非凡'",
    )
    assert.equal(old.prepare('SELECT count(*) n FROM vod_titles').get()?.n, 2)
  } finally {
    old.close()
  }
  const next = openDatabase(path)
  try {
    assert.equal(reader(next).web({}).total, 0)
    next.exec('UPDATE vod_settings SET show_adult=1')
    assert.equal(reader(next).web({}).total, 0)
    assert.equal(reader(next).web({ category: '里番' }).total, 2)
  } finally {
    next.close()
  }
  const again = openDatabase(path)
  try {
    assert.equal(reader(again).web({ category: '里番' }).total, 2)
    assert.equal(again.prepare("SELECT 1 FROM sources WHERE title='魔都'").get(), undefined)
    assert.equal(again.prepare('PRAGMA quick_check').get()?.quick_check, 'ok')
  } finally {
    again.close()
  }
})

test('旧片库补字段并保留已有数据，再启动不恢复已移除的来源', (t) => {
  const path = join(temporaryDirectory(t), 'data.db')
  const old = new DatabaseSync(path)
  old.exec(
    "CREATE TABLE streams(id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT UNIQUE,checked INTEGER DEFAULT 0,width INTEGER,height INTEGER,codec TEXT,elapsed INTEGER,error TEXT DEFAULT '',successes INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0); INSERT INTO streams(url) VALUES('https://media.tvhub.test/old')",
  )
  old.close()
  const first = openDatabase(path)
  first.prepare('INSERT INTO phone_settings(id,hours) VALUES(1,72)').run()
  const url = first.prepare('SELECT address FROM sources WHERE kind=?').get('list')!.address
  first.prepare('DELETE FROM sources WHERE address=?').run(url)
  first.close()
  const next = openDatabase(path)
  try {
    assert.equal(next.prepare('SELECT hours FROM phone_settings WHERE id=1').get()?.hours, 72)
    assert.equal(next.prepare('SELECT count(*) n FROM phone_ready').get()?.n, 0)
    assert.equal(next.prepare('SELECT failures FROM streams WHERE id=1').get()?.failures, 0)
    assert.equal(next.prepare('SELECT * FROM sources WHERE address=?').get(url), undefined)
    assert.equal(next.prepare('PRAGMA quick_check').get()?.quick_check, 'ok')
  } finally {
    next.close()
  }
})
