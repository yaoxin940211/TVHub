import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Response } from 'undici'
import { insertSource, openDatabase } from '../src/database.ts'
import { useOfflineSource } from '../src/network.ts'
import { syncVod } from '../src/vod.ts'
import { StoreSubscriptions } from '../src/stores.ts'
import { temporaryDirectory } from './helpers/workspace.ts'

process.env.TVHUB_OFFLINE = '1'
const root = 'https://store.tvhub.test/index.json'
const movie = {
  vod_id: 1,
  vod_name: '星球',
  type_name: '电影',
  vod_play_url: '正片$https://media.tvhub.test/1.mp4',
}
const page = { code: 1, page: 1, pagecount: 1, total: 1, list: [movie] }
function simulate(routes: Record<string, unknown>) {
  const requests: URL[] = []
  useOfflineSource(async (url, signal) => {
    signal.throwIfAborted()
    const target = new URL(url)
    requests.push(target)
    const value = routes[target.pathname]
    if (!value) throw Error('模拟失效')
    return Object.defineProperty(
      new Response(typeof value === 'string' ? value : JSON.stringify(value)),
      'url',
      { value: url },
    )
  })
  return requests
}

test('多仓递归解析、去重，跳过插件、内网、失效配置和无法入库的来源', async (t) => {
  const db = openDatabase(':memory:', { defaults: false })
  t.after(() => db.close())
  const ids: number[] = []
  const stores = new StoreSubscriptions(db, (id) => ids.push(id))
  const requests = simulate({
    '/index.json': { storeHouse: [{ sourceUrl: './sub/list.json' }] },
    '/sub/list.json': {
      urls: [
        { url: root },
        { url: './config.jpg' },
        { url: './config.jpg' },
        { url: './missing' },
        { url: 'http://localhost/a' },
      ],
    },
    '/sub/config.jpg': `{// 测试配置
      "spider":"https://store.tvhub.test/a.jar",
      "sites":[{"name":"电影","api":"/vod?key=test","type":1},{"api":"/vod/?key=test&ac=list","type":1},{"type":3,"api":"https://store.tvhub.test/plugin.js"},{"type":1,"api":"/empty"},{"api":"/private","type":1}],
      "lives":[{"name":"频道","url":"./live.txt"},{"url":"http://192.168.1.1/list"},{"url":"/single"},{"url":"/bad"},{"url":"/private-list"}],
    }`,
    '/vod': page,
    '/empty': { ...page, list: [] },
    '/private': { ...page, list: [{ ...movie, vod_play_url: 'http://127.0.0.1/1.mp4' }] },
    '/sub/live.txt': '测试频道,https://media.tvhub.test/live.m3u8',
    '/single': '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\n1.ts',
    '/bad': '<html>error, unavailable</html>',
    '/private-list': '#EXTM3U\n#EXTINF:-1,内网\nhttp://10.0.0.1/a.m3u8',
  })
  assert.throws(() => stores.add('', 'http://127.0.0.1/config'))
  stores.add('测试', root)
  assert.throws(() => stores.add('重复', root + '#test'), /已添加/)
  await stores.idle()
  const [store] = stores.list()
  assert.deepEqual([store.added, store.vod, store.live, store.scanning], [2, 1, 1, false])
  assert.match(store.message, /失败|未通过/)
  assert.equal(ids.length, 2)
  assert.deepEqual(
    db
      .prepare('SELECT title FROM sources ORDER BY kind')
      .all()
      .map((x) => x.title),
    ['频道', '电影'],
  )
  assert(requests.every((x) => x.host === 'store.tvhub.test' && !/plugin|jar/.test(x.pathname)))
  assert.equal(requests.filter((x) => x.pathname === '/index.json').length, 1)
  const vod = requests.filter((x) => x.pathname === '/vod')
  assert.equal(vod.length, 1)
  assert.equal(vod[0].searchParams.get('ac'), 'detail')
  assert.equal(vod[0].searchParams.get('key'), 'test')
})

test('多仓定时增补，保留停用状态和删除记录，重启与退订不影响已导入来源', async (t) => {
  let next: ReturnType<typeof openDatabase>
  t.after(() => next?.close())
  const file = join(temporaryDirectory(t), 'library.db')
  const routes: Record<string, unknown> = {
    '/index.json': { sites: [{ type: 1, api: '/vod' }], lives: [{ url: '/live' }] },
    '/live': '#EXTM3U\n#EXTINF:-1,测试\nhttps://media.tvhub.test/live.m3u8',
    '/vod': page,
  }
  const requests = simulate(routes)
  const db = openDatabase(file, { defaults: false })
  insertSource(db, '停用', 'vod', 'https://store.tvhub.test/vod/')
  db.exec('UPDATE sources SET enabled=0')
  const first = new StoreSubscriptions(db, () => {})
  const id = first.add('测试', root)
  await first.idle()
  first.syncDue()
  await first.idle()
  assert.equal(requests.length, 2)
  db.exec("DELETE FROM sources WHERE kind='list'; UPDATE stores SET updated=0")
  db.close()
  next = openDatabase(file, { defaults: false })
  const stores = new StoreSubscriptions(next, () => {})
  routes['/index.json'] = { lives: [{ url: '/live' }, { url: '/new' }] }
  routes['/new'] = routes['/live']
  stores.syncDue()
  await stores.idle()
  assert.equal(stores.list()[0].added, 1)
  assert.equal(next.prepare("SELECT enabled FROM sources WHERE kind='vod'").get()?.enabled, 0)
  assert.equal(
    next.prepare("SELECT address FROM sources WHERE kind='list'").get()?.address,
    'https://store.tvhub.test/new',
  )
  assert.equal(requests.filter((x) => x.pathname === '/live').length, 1)
  stores.change('toggle', id)
  assert.throws(() => stores.change('sync', id), /停用/)
  routes['/index.json'] = '不是配置'
  stores.change('toggle', id)
  await stores.idle()
  assert.match(stores.list()[0].message, /配置/)
  stores.change('remove', id)
  assert.deepEqual(stores.list(), [])
  assert.equal(next.prepare('SELECT count(*) n FROM sources').get()?.n, 2)
  assert.equal(next.prepare('SELECT count(*) n FROM store_entries').get()?.n, 0)
})
test('多仓停用中断正在等待的请求，重复扫描不并发，重新启用后可继续', async (t) => {
  const db = openDatabase(':memory:', { defaults: false })
  t.after(() => db.close())
  const stores = new StoreSubscriptions(db, () => {})
  let requests = 0
  let start!: () => void
  const started = new Promise<void>((resolve) => {
    start = resolve
  })
  useOfflineSource(async (_url, signal) => {
    requests++
    start()
    return new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    )
  })
  const id = stores.add('测试', root)
  await started
  stores.change('sync', id)
  assert(stores.list()[0].scanning)
  stores.change('toggle', id)
  await stores.idle()
  assert.equal(requests, 1)
  assert.equal(stores.list()[0].updated, 0)
  assert(!stores.list()[0].scanning)
  const ext = Buffer.from('https://store.tvhub.test/list').toString('base64')
  simulate({
    '/index.json': {
      lives: [{ channels: [{ name: '直播', urls: ['proxy://do=live?type=txt&ext=' + ext] }] }],
    },
    '/list': '电视,https://media.tvhub.test/tv.m3u8',
  })
  stores.change('toggle', id)
  await stores.idle()
  assert.equal(stores.list()[0].live, 1)
})

test('多仓限制单轮新增数量，重扫时补齐剩余来源，多个订阅共用同一份片库', async (t) => {
  const db = openDatabase(':memory:', { defaults: false })
  t.after(() => db.close())
  const added: number[] = []
  const stores = new StoreSubscriptions(db, (id) => added.push(id))
  const lives = Array.from({ length: 32 }, (_, i) => ({ url: '/list' + i }))
  const requests = simulate({
    '/index.json': { lives },
    '/other': { lives: [lives[0]] },
    ...Object.fromEntries(lives.map(({ url }) => [url, '电视,https://media.tvhub.test/tv.m3u8'])),
  })
  const id = stores.add('第一仓', root)
  await stores.idle()
  assert.equal(added.length, 30)
  assert.match(stores.list()[0].message, /上限/)
  stores.change('sync', id)
  stores.add('第二仓', new URL('/other', root).href)
  await stores.idle()
  assert.equal(added.length, 32)
  assert.equal(stores.list()[0].live, 32)
  assert.equal(stores.list()[1].live, 1)
  assert.equal(stores.list()[1].added, 0)
  assert.equal(requests.filter((x) => x.pathname.startsWith('/list')).length, 34)
})
test('多仓提取点播接口后沿用片库采集流程，遇到失效站点仍能正常入库', async (t) => {
  const db = openDatabase(':memory:', { defaults: false })
  t.after(() => db.close())
  simulate({
    '/index.json': {
      sites: [
        { type: 1, api: '/missing' },
        { type: 1, api: '/api.php/provide/vod/' },
      ],
    },
    '/api.php/provide/vod/': page,
  })
  const jobs: Promise<void>[] = []
  const stores = new StoreSubscriptions(db, (id) => {
    const source = db.prepare("SELECT address FROM sources WHERE id=? AND kind='vod'").get(id)
    jobs.push(syncVod(db, id, String(source?.address)))
  })
  stores.add('片库', root)
  await stores.idle()
  await Promise.all(jobs)
  assert.equal(jobs.length, 1)
  assert.equal(db.prepare('SELECT name FROM vod').get()?.name, movie.vod_name)
  assert.equal(db.prepare('SELECT count FROM sources').get()?.count, 1)
})
