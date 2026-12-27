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

test('旧库升级按来源和标签隐藏成人影片，保留删除记录和重启后的选择', (t) => {
  const path = join(temporaryDirectory(t), 'old.db')
  const old = openDatabase(path)
  try {
    const source = old.prepare("SELECT id FROM sources WHERE title='光速'").get()!.id
    old.prepare("UPDATE sources SET title='精品 | 采集' WHERE id=?").run(source)
    const cards = String(old.prepare("SELECT sql FROM sqlite_master WHERE name='vod_cards'").get()!.sql)
    old.exec(`DELETE FROM sources WHERE title='魔都';
    DROP VIEW vod_refresh;
    DROP TABLE vod_source_rules;
    DROP TABLE vod_film_rules;
    DROP TABLE vod_keywords;
    DROP INDEX vod_rule_fields;
    DROP TRIGGER card_visibility;
    DROP TABLE vod_settings;
    DROP VIEW vod_cards;
    DROP VIEW vod_visible;
    ${cards.replace('vod_visible', 'vod')};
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
    assert.equal(reader(next).web({}).total, 2)
  } finally {
    next.close()
  }
  const again = openDatabase(path)
  try {
    assert.equal(reader(again).web({}).total, 2)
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
