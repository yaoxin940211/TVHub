import { rm } from 'node:fs/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { initVod, storePage } from '../src/vod.ts'
import { initVodIndex } from '../src/vod-index.ts'
import { initSearch, updateSearch } from '../src/search-index.ts'
import { reader } from '../src/catalog-query.ts'
import { startCatalog, closeCatalog, readCatalog, maintenance } from '../src/catalog.ts'

function fixture(file = ':memory:') {
  const db = new DatabaseSync(file)
  db.exec(
    `PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;CREATE TABLE sources(id INTEGER PRIMARY KEY,title TEXT,kind TEXT,address TEXT,enabled INTEGER DEFAULT 1,count INTEGER DEFAULT 0,error TEXT DEFAULT '',updated INTEGER DEFAULT 0)`,
  )
  initVod(db)
  initVodIndex(db)
  return db
}
const base = 'https://example.org/'
const titles = [
  '三体',
  '流浪地球2',
  '杨 "小" 凤',
  '三体：第一季',
  'The Three-Body Problem',
  '动画🍊',
  'ABC * AND + -',
]
function row(name: string, i: number) {
  return {
    vod_id: i + 1,
    vod_name: name,
    vod_year: 2022,
    vod_actor: '演员' + i,
    vod_director: '白梅',
    type_name: '剧情片',
    vod_play_url: '正片$https://example.org/' + i + '.mp4',
  }
}
test('成人影片默认隐藏，切换时同步更新搜索、精选、合并线路和分类统计', (t) => {
  const db = fixture()
  t.after(() => db.close())
  db.exec("UPDATE sources SET title='大地 | 采集' WHERE id=2")
  storePage(
    db,
    1,
    [
      row('普通影片', 0),
      { ...row('普通短剧', 1), type_name: 'AI短剧' },
      { ...row('标记影片', 2), vod_class: '剧情,情色' },
      row('测试18禁', 3),
      { ...row('分类影片', 4), type_name: '伦理片', vod_class: '剧情' },
    ],
    base,
  )
  storePage(
    db,
    2,
    [row('普通影片', 0), { ...row('测试动漫', 1), type_name: '卡通动漫', vod_area: '测试地区' }],
    base,
  )
  initSearch(db)
  updateSearch(db)
  const r = reader(db)
  const show = (v: number) => db.prepare('UPDATE vod_settings SET show_adult=? WHERE id=1').run(v)
  const checkHidden = () => {
    assert.equal(r.web({}).total, 2)
    assert.ok(!r.web({}).areas.includes('测试地区'))
    assert.equal(r.web({ q: '影片' }).total, 1)
    assert.equal(r.web({ q: '普通影片' }).items[0].sources, 1)
    assert.equal(r.web({}).featuredMovies?.length, 1)
    assert.equal(r.stats().categories['动漫'], undefined)
  }
  checkHidden()
  show(1)
  const adult = { category: '里番' }
  assert.equal(r.web({}).adultTab, true)
  assert.equal(r.web({}).total, 1)
  assert.equal(r.web({ category: '动漫' }).total, 0)
  assert.equal(r.web({ q: '测试动漫' }).total, 0)
  assert.ok(!r.web({}).areas.includes('测试地区'))
  assert.ok(r.web(adult).areas.includes('测试地区'))
  assert.equal(r.web(adult).total, 5)
  assert.equal(r.web({ ...adult, q: '普通影片' }).items[0].sources, 2)
  const film = r.web({ ...adult, q: '测试动漫', area: '测试地区' }).items[0].film
  assert.equal(r.web({ ids: film }).total, 0)
  assert.equal(r.web({ ...adult, ids: film }).total, 1)
  assert.equal(r.web({ ...adult, q: '测试动漫' }).featuredMovies, undefined)
  assert.deepEqual(
    r.web({}).featuredMovies?.map((x) => x.name),
    ['普通短剧'],
  )
  updateSearch(db)
  assert.equal(r.web({ q: '影片' }).total, 0)
  assert.equal(r.web({ ...adult, q: '影片' }).total, 3)
  show(0)
  assert.equal(r.web({}).adultTab, false)
  assert.equal(r.web(adult).total, 0)
  assert.equal(r.web({ ids: film }).total, 0)
  checkHidden()
  updateSearch(db)
  checkHidden()
  storePage(db, 1, [row('标记影片', 2)], base)
  assert.equal(r.web({ q: '标记影片' }).total, 1)
})

test('里番单独分页，普通精选、搜索和收藏不混入成人片', (t) => {
  const db = fixture()
  t.after(() => db.close())
  db.exec('UPDATE vod_settings SET show_adult=1')
  storePage(
    db,
    1,
    Array.from({ length: 28 }, (_, i) => ({
      ...row(i ? '分级样片' + i : '流浪地球2', i),
      vod_year: 2023,
      vod_class: '18禁',
    })),
    base,
  )
  const r = reader(db)
  const normal = r.web({})
  assert.equal(normal.total, 0)
  assert.equal(normal.feature, undefined)
  assert.deepEqual(normal.featuredMovies, [])
  const first = r.web({ category: '里番', year: '2023' })
  assert.equal(first.items.length, 24)
  assert.equal(first.pages, 2)
  assert.equal(r.web({ category: '里番', page: '2' }).items.length, 4)
  assert.equal(r.web({ view: '1', ids: first.items[0].film }).total, 0)
  assert.equal(r.web({ view: '2', ids: first.items[0].film, category: '里番' }).total, 1)
})

test('中文索引覆盖单字、短词、标点和演员导演，未编入或已变化时与子串检索一致', (t) => {
  const db = fixture()
  t.after(() => db.close())
  storePage(db, 1, titles.map(row), base)
  assert.equal(initSearch(db), true)
  initSearch(db)
  const r = reader(db)
  const check = () => {
    for (const q of [
      '三体',
      '体',
      '三体：',
      '杨 "小" 凤',
      'thE',
      'The Three',
      'AND',
      'A*',
      '🍊',
      '导演',
      '演员3',
      '白梅',
      '新版',
      '"',
      'a"b',
      '*',
      'ABC * AND + -',
    ]) {
      const rows = db.prepare('SELECT film FROM vod_titles WHERE instr(searchable,lower(?))').all(q)
      assert.deepEqual(
        r
          .web({ q })
          .items.map((x) => x.film)
          .sort(),
        rows.map((x) => x.film).sort(),
        q,
      )
    }
  }
  check()
  updateSearch(db, 2)
  check()
  updateSearch(db)
  check()
  assert.equal(r.web({ q: '三体' }).items[0].name, '三体')
  storePage(db, 1, [row('新版', 0)], base)
  storePage(db, 2, [row('新版', 0)], base)
  check()
  updateSearch(db)
  db.exec('UPDATE sources SET enabled=0 WHERE id=1')
  check()
  updateSearch(db)
  db.exec('VACUUM')
  check()
  db.exec('UPDATE sources SET enabled=1 WHERE id=1')
  updateSearch(db)
  check()
})
test('后台查询线程同时支持片库、Emby、统计、停用和移除', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tvhub-search-'))
  const file = join(dir, 'test.db')
  const db = fixture(file)
  t.after(async () => {
    await closeCatalog()
    db.close()
    await rm(dir, { force: true, recursive: true, maxRetries: 8, retryDelay: 125 })
  })
  storePage(db, 1, titles.map(row), base)
  startCatalog(db, file)
  const [web, list, stats] = await Promise.all([
    readCatalog(db, 'web', { q: '三体' }),
    readCatalog(db, 'titles', { where: [], args: [], search: '三体', offset: 0, limit: 2, order: 'name' }),
    readCatalog(db, 'stats', null),
  ])
  assert.equal(web.total, 2)
  assert.equal(web.featuredMovies?.length, 5)
  assert.deepEqual(
    (await readCatalog(db, 'web', { q: '没有结果', page: '2', category: '电视剧' })).featuredMovies,
    web.featuredMovies,
  )
  assert.equal((await readCatalog(db, 'web', { view: '1' })).featuredMovies, undefined)
  assert.equal(list.total, 2)
  assert.equal(stats.titles, titles.length)
  storePage(db, 1, [{ ...row('分级样片', 100), vod_remarks: '18禁' }], base)
  const emby = () =>
    readCatalog(db, 'titles', { where: [], args: [], search: '分级样片', offset: 0, limit: 2, order: 'name' })
  assert.equal((await emby()).total, 0)
  await maintenance({ action: 'adult', id: 0, show: true })
  assert.equal((await emby()).total, 1)
  assert.equal((await readCatalog(db, 'web', { q: '分级样片' })).total, 0)
  assert.equal((await readCatalog(db, 'web', { category: '里番', q: '分级样片' })).total, 1)
  await maintenance({ action: 'adult', id: 0, show: false })
  assert.equal((await emby()).total, 0)
  await maintenance({ action: 'toggle', id: 1 })
  assert.equal((await readCatalog(db, 'web', { q: '三体' })).total, 0)
  await maintenance({ action: 'remove', id: 1 })
  assert.equal(db.prepare('SELECT count(*) n FROM vod').get()?.n, 0)
})

test('宽泛短词查询总数、精确标题优先及翻页，在刷新和索引变更前后都与全扫描一致', (t) => {
  const db = fixture()
  t.after(() => db.close())
  const data = Array.from({ length: 2025 }, (_, i) => ({
    ...row(i === 0 ? 'A' : '样片a' + i, i),
    vod_time: '2020-01-' + ((i % 25) + 1),
  }))
  storePage(db, 1, data, base)
  initSearch(db)
  while (updateSearch(db)) {
    /* process all dirty batches */
  }
  const queries = reader(db)
  const check = () => {
    for (const q of ['a', 'A', '片a', '样', '样片']) {
      for (const page of [1, 3, 80, 119]) {
        const result = queries.web({ q, page: String(page) })
        const rows = db
          .prepare(
            'SELECT film FROM vod_titles WHERE instr(searchable,lower(?)) ORDER BY (name=?) DESC,updated DESC,film',
          )
          .all(q, q)
        assert.equal(result.total, rows.length)
        assert.deepEqual(
          result.items.map((x) => x.film),
          rows.slice(24 * (page - 1), page * 24).map((x) => x.film),
        )
      }
    }
  }
  check()
  storePage(db, 1, [row('已改名', 0)], base)
  check()
  updateSearch(db)
  check()
})

test('后台大来源变更支持中断后恢复，其他来源同名片目及其索引始终保留', async (t) => {
  const { resumeChanges, changeSource } = await import('../src/catalog-changes.ts')
  const db = fixture()
  t.after(() => db.close())
  const data = Array.from({ length: 325 }, (_, i) => row('样本 ' + i, i))
  storePage(db, 1, data, base)
  storePage(db, 2, data.slice(0, 17), base)
  initSearch(db)
  while (updateSearch(db)) {
    /* process all dirty batches */
  }
  db.exec(
    "INSERT INTO vod_changes(source,action) VALUES(1,'toggle'); UPDATE sources SET enabled=0 WHERE id=1",
  )
  assert.equal(reader(db).stats().titles, 325)
  await resumeChanges(db)
  assert.equal(reader(db).stats().titles, 17)
  assert.equal(reader(db).stats().multiple, 0)
  assert.equal(reader(db).web({ q: '样本' }).total, 17)
  await changeSource(db, 1, 'toggle')
  assert.equal(reader(db).stats().multiple, 17)
  assert.equal(reader(db).web({ q: '样本' }).total, 325)
  db.exec(
    "INSERT INTO vod_changes(source,action) VALUES(1,'remove'); UPDATE sources SET enabled=0 WHERE id=1; DELETE FROM vod WHERE source=1 AND CAST(remote AS INTEGER)<40",
  )
  await resumeChanges(db)
  while (updateSearch(db)) {
    /* process all dirty batches */
  }
  assert.equal(reader(db).web({ q: '样本' }).total, 17)
  assert.equal(db.prepare('SELECT count(*) n FROM vod_changes').get()?.n, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM vod WHERE source=1').get()?.n, 0)
  assert.equal(db.prepare('SELECT 1 FROM sources WHERE id=1').get(), undefined)
})
