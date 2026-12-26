import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { parseVod, episodeKey, initVod, storePage } from '../src/vod.ts'
const base = 'https://example.org/api.php/provide/vod/'
const show = {
  vod_id: 5,
  vod_name: '测试剧',
  type_name: '国产剧',
  vod_year: '2025',
  vod_play_from: 'web$$$hls',
  vod_play_url:
    '正片$https://example.org/play/5$$$第02集$https://example.org/2.m3u8#第01集$https://example.org/1.m3u8?token=test',
  vod_content: '<p>测试&nbsp;剧集</p>',
}

test('苹果 CMS 分离播放组，跳过网页链接并按集数排序', () => {
  const item = parseVod(show, base)!
  assert.equal(item.category, '电视剧')
  assert.equal(item.routes.length, 1)
  assert.equal(item.routes[0].code, 'hls')
  assert.deepEqual(
    item.routes[0].episodes.map((x) => x.key),
    ['n1', 'n2'],
  )
  assert.equal(item.routes[0].episodes[0].url, 'https://example.org/1.m3u8?token=test')
  assert.equal(item.synopsis, '测试 剧集')
  assert.equal(episodeKey('第02集'), episodeKey('EP2'))
  assert.notEqual(episodeKey('第02集上'), episodeKey('第02集下'))
  assert.equal(parseVod({ ...show, vod_play_url: '正片$javascript:evil()' }, base), undefined)
})
test('电影单集使用相同换源标识，区分同名影片的年份和季数', () => {
  const movie = { ...show, type_name: '剧情片', vod_play_url: 'HD中字$https://example.org/movie.mp4' }
  const a = parseVod(movie, base)!
  assert.equal(a.routes[0].episodes[0].key, 'main')
  assert.equal(
    a.routes[0].episodes[0].key,
    parseVod({ ...movie, vod_play_url: '正片$/movie.m3u8' }, base)!.routes[0].episodes[0].key,
  )
  assert.notEqual(a.film, parseVod({ ...movie, vod_year: '2022' }, base)!.film)
  assert.notEqual(a.film, parseVod(show, base)!.film)
  assert.notEqual(parseVod({ ...show, vod_name: '测试剧第二季' }, base)!.film, parseVod(show, base)!.film)
})
test('升级仅补充新点播源，保留已有配置，重启不恢复已删除的来源', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE sources(id INTEGER PRIMARY KEY,title TEXT,kind TEXT,address TEXT,enabled INTEGER DEFAULT 1);
    CREATE TABLE vod(id INTEGER PRIMARY KEY,film TEXT,updated TEXT);
    INSERT INTO sources VALUES(5,'魔都','vod','https://caiji.moduapi.cc/api.php/provide/vod/',1),
      (7,'自定义量子','vod','https://lzzyapi.com/api.php/provide/vod',0),
      (8,'其他','vod','https://example.org/custom/',1);`)
  initVod(db)
  const names = () => db.prepare('SELECT title FROM sources ORDER BY id').all().map((s) => s.title)
  assert.deepEqual(names(), ['魔都', '自定义量子', '其他', '暴风', '厂长'])
  assert.equal(db.prepare('SELECT enabled FROM sources WHERE id=7').get()?.enabled, 0)
  db.exec("DELETE FROM sources WHERE title IN ('暴风','自定义量子')")
  initVod(db)
  assert.deepEqual(names(), ['魔都', '其他', '厂长'])
})
test('SQLite 按来源增量更新，跨站去重，删除单个来源保留其他线路', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(
      'PRAGMA foreign_keys=ON;CREATE TABLE sources(id INTEGER PRIMARY KEY,title TEXT,kind TEXT,address TEXT,count INTEGER DEFAULT 0)',
    )
    initVod(db)
    initVod(db)
    assert.deepEqual(
      db.prepare("SELECT title FROM sources WHERE kind='vod' ORDER BY id").all().map((s) => s.title),
      ['魔都', '非凡', '光速', '暴风', '量子', '厂长'],
    )
    storePage(db, 1, [show], base)
    storePage(db, 2, [{ ...show, vod_id: 27, type_name: '大陆剧' }], base)
    const id = db.prepare('SELECT id FROM vod WHERE source=1').get()!.id
    storePage(db, 1, [{ ...show, vod_remarks: '新增至 3 集' }], base)
    assert.equal(db.prepare('SELECT id FROM vod WHERE source=1').get()!.id, id)
    assert.equal(db.prepare('SELECT count(*) n FROM vod').get()!.n, 2)
    assert.equal(db.prepare('SELECT count(distinct film) n FROM vod').get()!.n, 1)
    assert.equal(db.prepare('SELECT remark FROM vod WHERE source=1').get()!.remark, '新增至 3 集')
    db.exec('DELETE FROM sources WHERE id=1')
    assert.equal(db.prepare('SELECT count(*) n FROM vod').get()!.n, 1)
  } finally {
    db.close()
  }
})
