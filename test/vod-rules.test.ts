import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { insertSource, openDatabase } from '../src/database.ts'
import { storePage } from '../src/vod.ts'
import { initSearch, updateSearch } from '../src/search-index.ts'
import { reader } from '../src/catalog-query.ts'
import { downloadOptions } from '../src/download-catalog.ts'
import { applyRule, parseRule, readRules } from '../src/vod-rules.ts'
import { temporaryDirectory } from './helpers/workspace.ts'
import { changeSource } from '../src/catalog-changes.ts'

const origin = 'https://example.org/'
function movie(name: string, id: number, year = '2025') {
  return {
    vod_id: id,
    vod_name: name,
    vod_year: year,
    type_name: '剧情片',
    vod_play_url: '正片$' + origin + id + '.mp4',
  }
}
test('片源只影响自己的线路，单片例外按年份生效，停用后白名单不能恢复线路', async (t) => {
  const db = openDatabase(':memory:', { defaults: false })
  t.after(() => db.close())
  const a = insertSource(db, '主站', 'vod', origin),
    b = insertSource(db, '备用', 'vod', origin + 'b')
  storePage(db, a, [movie('同名', 1), movie('同名', 2, '2024')], origin)
  storePage(db, b, [movie('同名', 1)], origin)
  initSearch(db)
  updateSearch(db)
  const r = reader(db)
  const film = r.web({ year: '2025' }).items[0].film
  applyRule(db, { kind: 'source', source: a, mode: 'hide' })
  assert.equal(r.web({ q: '同名' }).total, 1)
  assert.deepEqual(
    [...downloadOptions(db, film).values()].map((x) => x.source),
    [b],
  )
  applyRule(db, { kind: 'keywords', words: ['同名'] })
  assert.equal(r.web({}).total, 0)
  applyRule(db, { kind: 'source', source: b, mode: 'show' })
  assert.equal(r.web({}).total, 1)
  applyRule(db, { kind: 'film', film, mode: 'hide' })
  db.exec('UPDATE vod_settings SET show_adult=1')
  assert.equal(r.web({}).total, 0)
  assert.equal(downloadOptions(db, film).size, 0)
  applyRule(db, { kind: 'film', film, mode: 'show' })
  assert.equal(r.web({ q: '同名' }).items[0].sources, 2)
  assert.equal(r.web({ year: '2024' }).total, 0)
  await changeSource(db, a, 'toggle')
  await changeSource(db, b, 'toggle')
  assert.equal(r.web({}).total, 0)
  await changeSource(db, a, 'toggle')
  applyRule(db, { kind: 'film', film, mode: 'auto' })
  assert.equal(r.web({}).total, 0)
  await changeSource(db, a, 'remove')
  assert.equal(
    readRules(db).sources.some((x) => x.source === a),
    false,
  )
})

test('关键词按字面匹配片名、分类和备注，支持预览、后续采集、重启与清空', (t) => {
  const file = join(temporaryDirectory(t), 'rules.db')
  const db = openDatabase(file, { defaults: false })
  const source = insertSource(db, '主站', 'vod', origin)
  try {
    storePage(
      db,
      source,
      [movie('星海', 1), movie('100%_样片', 2), { ...movie('样片', 3), vod_class: '剧情,冷门' }],
      origin,
    )
    const r = reader(db)
    const words = ['%_', '冷门', 'test']
    assert.equal(r.preview(words), 2)
    assert.equal(r.web({}).total, 3)
    applyRule(db, { kind: 'keywords', words })
    storePage(db, source, [{ ...movie('样片续集', 4), vod_remarks: 'Test' }], origin)
    assert.equal(r.web({}).total, 1)
    const hidden = r.ruleFilms({ q: '样片', page: 1 })
    assert.equal(hidden.items.length, 3)
    assert.ok(hidden.items.every((x) => !x.visible))
    assert.ok(hidden.items.every((x) => x.reasons[0].reason.includes('关键词')))
    assert.equal(r.preview(['星海']), 1)
    applyRule(db, { kind: 'film', film: hidden.items[0].film, mode: 'show' })
    assert.equal(r.web({}).total, 2)
    assert.throws(() => applyRule(db, { kind: 'source', source: 999, mode: 'show' }))
    assert.throws(() => applyRule(db, { kind: 'film', film: 'a'.repeat(24), mode: 'show' }))
  } finally {
    db.close()
  }
  const next = openDatabase(file, { defaults: false })
  try {
    assert.equal(reader(next).web({}).total, 2)
    assert.equal(reader(next).ruleFilms({ q: '', page: 1 }).items.length, 1)
    assert.equal(readRules(next).words.length, 3)
    applyRule(next, { kind: 'keywords', words: [] })
    assert.equal(reader(next).web({}).total, 4)
  } finally {
    next.close()
  }
})

test('只有总开关的旧库升级保留设置，片源规则重启后继续生效', (t) => {
  const path = join(temporaryDirectory(t), 'existing.db')
  const db = openDatabase(path, { defaults: false })
  const source = insertSource(db, '测试片源', 'vod', origin)
  try {
    storePage(db, source, [movie('分级影片18禁', 1)], origin)
    db.exec(`UPDATE vod_settings SET show_adult=1;
    DROP TRIGGER card_visibility;
    DROP VIEW vod_refresh;
    DROP VIEW vod_visible;
    CREATE VIEW vod_visible AS SELECT * FROM vod WHERE adult=0 OR (SELECT show_adult FROM vod_settings WHERE id=1)=1;
    DROP INDEX vod_rule_fields;
    DROP TABLE vod_source_rules;
    DROP TABLE vod_film_rules;
    DROP TABLE vod_keywords;
    ALTER TABLE vod_settings DROP COLUMN rules_version;
    CREATE TRIGGER card_visibility AFTER UPDATE OF show_adult ON vod_settings BEGIN SELECT 1; END;`)
  } finally {
    db.close()
  }
  const upgraded = openDatabase(path, { defaults: false })
  try {
    assert.equal(reader(upgraded).web({ category: '里番' }).total, 1)
    const rule = { kind: 'source', source, mode: 'hide' } as const
    applyRule(upgraded, rule)
    assert.equal(reader(upgraded).web({ category: '里番' }).total, 0)
  } finally {
    upgraded.close()
  }
  const again = openDatabase(path, { defaults: false })
  try {
    assert.equal(reader(again).web({ category: '里番' }).total, 0)
    assert.equal(readRules(again).sources[0].mode, 'hide')
    applyRule(again, { kind: 'source', source, mode: 'auto' })
    assert.equal(reader(again).web({ category: '里番' }).total, 1)
    again.exec('UPDATE vod_settings SET show_adult=0')
    assert.equal(reader(again).web({ category: '里番' }).total, 0)
    assert.equal(again.prepare('PRAGMA quick_check').get()?.quick_check, 'ok')
  } finally {
    again.close()
  }
})

test('过滤规则拒绝无效目标和过长关键词，忽略重复关键词', () => {
  assert.deepEqual(parseRule({ kind: 'keywords', words: [' ABC ', 'abc', '   '] }), {
    kind: 'keywords',
    words: ['abc'],
  })
  for (const bad of [
    null,
    {},
    { kind: 'source', source: '2', mode: 'show' },
    { kind: 'film', film: 'a'.repeat(24), mode: 'visible' },
    { kind: 'keywords', words: ['x'.repeat(41)] },
    { kind: 'keywords', words: [false] },
  ])
    assert.throws(() => parseRule(bad))
})
