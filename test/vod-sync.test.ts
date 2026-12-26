import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { initVod, storePage, needsHistory, syncVod } from '../src/vod.ts'
import { initVodIndex } from '../src/vod-index.ts'
const base = 'https://example.org/api.php/provide/vod/'
function fixture() {
  const db = new DatabaseSync(':memory:')
  db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE sources(id INTEGER PRIMARY KEY,title TEXT,kind TEXT,address TEXT,
   enabled INTEGER DEFAULT 1,count INTEGER DEFAULT 0,error TEXT DEFAULT '',updated INTEGER DEFAULT 0)`)
  initVod(db)
  initVodIndex(db)
  return db
}
function item(n: number, time = '2026-12-01 12:00:00') {
  return {
    vod_id: n,
    vod_name: '影片' + n,
    vod_year: '2026',
    type_name: '剧情片',
    vod_actor: '演员' + n,
    vod_time: time,
    vod_play_url: '正片$https://example.org/' + n + '.m3u8',
  }
}

test('历史断点续采不漏页，增量覆盖相同时间和超过 24 页的更新，失败不推进游标', async (t) => {
  const db = fixture()
  t.after(() => db.close())
  let fail = 2
  const expected = Array.from({ length: 27 }, (_, i) => i + 1)
  let calls: number[] = []
  const page = async (_base: string, n: number) => {
    calls.push(n)
    if (n === fail) throw Error('连接中断')
    return { items: [item(n, n === 1 ? '2026-12-02 10:00:00' : '2026-12-01 12:00:00')], pages: 27, total: 27 }
  }
  await assert.rejects(syncVod(db, 1, base, '', page), /第 2 页/)
  assert.equal(needsHistory(db, 1), true)
  assert.equal(db.prepare('select count(*) n from vod_pages').get()?.n, 26)
  const cursor = () => db.prepare('select last from vod_cursor where source=1').get()?.last
  assert.equal(cursor(), undefined)
  fail = 0
  calls = []
  await syncVod(db, 1, base, '', page)
  assert.deepEqual(calls, [1, 2, 1, 2])
  assert.equal(needsHistory(db, 1), false)
  assert.equal(cursor(), '2026-12-02 10:00:00')
  assert.equal(db.prepare('select count(*) n from vod_titles').get()?.n, 27)
  const latest = '2026-12-03 10:00:00'
  const update = async (_base: string, n: number) => {
    calls.push(n)
    if (n === fail) throw Error('连接中断')
    return { items: [item(100 + n, n === 27 ? '2026-12-02 10:00:00' : latest)], pages: 27, total: 27 }
  }
  fail = 26
  await assert.rejects(syncVod(db, 1, base, '', update), /第 26 页/)
  assert.equal(cursor(), '2026-12-02 10:00:00')
  fail = 0
  calls = []
  await syncVod(db, 1, base, '', update)
  assert.deepEqual(calls, expected)
  assert.equal(cursor(), latest)
  assert.equal(db.prepare('select count(*) n from vod_titles').get()?.n, 54)
  calls = []
  await syncVod(db, 1, base, '', page)
  assert.deepEqual(calls, [1])
})

test('跨站索引随更名、停用、归档恢复和来源删除更新，失败回滚分页', (t) => {
  const db = fixture()
  t.after(() => db.close())
  const n = () => db.prepare('select count(*) n from vod_titles').get()?.n
  storePage(db, 1, [item(1)], base)
  storePage(db, 2, [{ ...item(1), vod_actor: '第二位演员' }], base)
  assert.equal(n(), 1)
  assert.equal(
    db.prepare("select sources from vod_titles where searchable like '%第二位演员%'").get()?.sources,
    2,
  )
  db.exec('update sources set enabled=0 where id=2')
  assert.equal(db.prepare('select sources from vod_titles').get()?.sources, 1)
  db.exec('update sources set enabled=1 where id=2')
  storePage(db, 1, [{ ...item(1), vod_name: '新名字' }], base)
  assert.equal(n(), 2)
  storePage(db, 1, [{ ...item(1), vod_play_url: '' }], base)
  assert.equal(n(), 1)
  assert.equal(db.prepare('select count(*) n from vod_archive').get()?.n, 1)
  storePage(db, 1, [{ ...item(1), type_name: '言情总裁' }], base)
  assert.equal(db.prepare('select count(*) n from vod_archive').get()?.n, 0)
  assert.equal(db.prepare('select category from vod where source=1').get()?.category, '短剧')
  db.exec('delete from sources where id=1')
  assert.equal(n(), 1)
  assert.throws(() => storePage(db, 2, [item(2), {}], base, 3), /ID/)
  assert.equal(n(), 1)
  assert.equal(db.prepare('select count(*) n from vod_pages').get()?.n, 0)
})

test('全量过程中新增尾页，头部回查和末页补采覆盖全部记录', async (t) => {
  const db = fixture()
  t.after(() => db.close())
  let requests = 0
  await syncVod(db, 1, base, '', async (_, n) => {
    requests++
    if (requests === 1) return { items: [item(2)], pages: 2, total: 2 }
    return {
      items: [item(4 - n, n === 1 ? '2026-12-02 00:00:00' : '2026-11-30 00:00:00')],
      pages: 3,
      total: 3,
    }
  })
  assert.equal(db.prepare('select count(*) n from vod_pages').get()?.n, 3)
  assert.equal(db.prepare('select count(*) n from vod_titles').get()?.n, 3)
  assert.equal(needsHistory(db, 1), false)
})

test('采集站分页边界重复时换页大小补回漏项', async (t) => {
  const db = fixture()
  t.after(() => db.close())
  const calls: number[][] = []
  await syncVod(db, 1, base, '', async (_, n, _keyword, size = 100) => {
    calls.push([n, size])
    const ids = size === 3 ? [4, 5, 6] : n === 1 ? [1, 2, 3, 4] : [4, 6, 7, 8]
    return {
      items: ids.map((i) => item(i, i === 1 ? '2026-12-03 00:00:00' : '2026-12-01 00:00:00')),
      pages: size === 3 ? 3 : 2,
      total: 8,
    }
  })
  assert.deepEqual(calls.at(-1), [2, 3])
  assert.equal(db.prepare('select count(*) n from vod_titles').get()?.n, 8)
  assert.equal(needsHistory(db, 1), false)
})
