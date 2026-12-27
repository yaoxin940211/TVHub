import { openLibrary, resolveStream } from '../src/library.ts'
import { installAuth } from '../src/auth.ts'
import { installViewers } from '../src/viewers.ts'
import { installEmby } from '../src/emby.ts'
import { installIptv, liveUrls } from '../src/iptv.ts'
import { installMedia } from '../src/media.ts'
import { installDownloads } from '../src/downloads.ts'
import { installPhoneDownloads } from '../src/phone-downloads.ts'
import { downloadOptions } from '../src/download-catalog.ts'
import { resolveVod, installVod } from '../src/vod-api.ts'
import { installPlayback } from '../src/playback-api.ts'
import { VideoCache } from '../src/video-cache.ts'
import { runtimeSnapshot, history } from '../src/runtime.ts'
import { rm } from 'node:fs/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { listenOnLoopback } from './helpers/listen.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { Response } from 'undici'
import { parseGuide } from '../src/parse.ts'
import { playlistSeconds } from '../src/media.ts'
test('从点播清单提取时长，不把滚动的直播窗口当作总时长', () => {
  const body = '#EXTM3U\n#EXTINF:3.5,\na.ts\n#EXTINF:4,\nb.ts\n'
  assert.equal(playlistSeconds(body), 0)
  assert.equal(playlistSeconds(body + '#EXT-X-ENDLIST'), 7.5)
})
import { storePage } from '../src/vod.ts'

test('局域网订阅和跨客户端播放', async (t) => {
  const cwd = process.cwd()
  const tmp = mkdtempSync(join(tmpdir(), 'tvhub-client-'))
  process.chdir(tmp)
  const db = openLibrary()
  const cache = new VideoCache()
  await cache.ready
  const app = express()
  app.use((_req, res, next) => {
    res.locals.local = app.locals.allowQueue === true
    next()
  })
  installAuth(app)
  const serverId = installViewers(app)
  const downloads = installDownloads(app, db, join(tmp, 'downloads'), async (_url, _work, file) => {
    writeFileSync(file, 'saved-video')
    return 11
  })
  let now = Date.now()
  const phones = installPhoneDownloads(app, db, downloads.completedFile, {
    now: () => now,
    prepare: async (_url, _work, file) => {
      writeFileSync(file, 'phone-video')
      return 11
    },
  })
  const local = phones.playback(downloads)
  installPlayback(app, cache, local.report)
  installVod(app, cache, local.savedPaths)
  installIptv(app)
  const upstream: string[] = []
  const ts = Buffer.alloc(188, 0)
  ts.set([0x47, 0x41, 0, 0x10])
  installEmby(
    app,
    serverId,
    installMedia(
      app,
      resolveStream,
      resolveVod,
      liveUrls,
      async (url) => {
        upstream.push(url)
        const body = url.endsWith('.ts')
          ? ts
          : '#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nseg.ts\n#EXT-X-ENDLIST'
        return Object.defineProperty(new Response(body), 'url', { value: url })
      },
      undefined,
      local.playbackFile,
    ),
    local.savedPaths,
    local.report,
  )
  const server = await listenOnLoopback(app)
  t.after(async () => {
    server.close()
    phones()
    downloads.close()
    db.close()
    process.chdir(cwd)
    await rm(tmp, { force: true, recursive: true, maxRetries: 8, retryDelay: 125 })
  })
  const addr = server.address()
  assert(addr && typeof addr !== 'string')
  const base = 'http://127.0.0.1:' + addr.port
  const password = (type: string) =>
    readFileSync('data/initial-' + type + '.txt', 'utf8')
      .split('\n')[1]
      .split(' ')[1]
  const call = (path: string, body?: object, token = '', cookie = '') =>
    fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-TVHub': '1', 'X-Emby-Token': token, 'Content-Type': 'application/json', cookie },
      body: body && JSON.stringify(body),
    })
  const login = async (name = 'home', pw = password('viewer')) => {
    const r = await call('/emby/users/authenticatebyname', { Username: name, Pw: pw })
    assert.equal(r.status, 200)
    return r.json()
  }
  await t.test('M3U 按名称合并，过滤失效源，节目单与订阅 ID 对齐', async () => {
    db.exec(`INSERT INTO streams(url,height,codec,elapsed) VALUES('https://example.org/a.m3u8',720,'h264',120),('https://example.org/b.m3u8',1080,'h264',140),('https://example.org/c.m3u8',null,null,null);
 INSERT INTO entries VALUES(1,1,'A&B','地方','A'),(1,2,'A&B','地方','A'),(1,3,'失效频道','地方','C')`)
    const now = Math.floor(Date.now() / 1000) * 1000
    db.prepare('insert into programs values(4,?,?,?,?,?)').run('A', 'A&B', now, now + 900000, '节目 <A> & B')
    const sub = await (await call('/live.m3u')).text()
    const id = sub.match(/tvg-id="([^"]+)"/)![1]
    assert.equal(sub.split('#EXTINF:').length, 2)
    assert(sub.includes(base + '/live/' + id + '.m3u8'))
    assert(!sub.includes('example.org'))
    assert.equal(liveUrls(id)[0], 'https://example.org/b.m3u8')
    assert((await (await call('/live.m3u?all=1')).text()).includes('失效频道'))
    const epg = parseGuide(await (await call('/epg.xml')).text())
    assert.deepEqual(epg, [{ id, name: 'A&B', start: now, end: now + 900000, title: '节目 <A> & B' }])
  })
  await t.test('播放器心跳恢复过期会话，不重复计算首帧或把中断算作启动失败', async () => {
    const event = (kind: string) =>
      call('/api/playback/event', {
        id: '7a2ee4d413c4d287',
        path: '/media/2.m3u8',
        kind,
        height: 1080,
        buffer: 5,
        first: 650,
      })
    assert.equal((await event('playing')).status, 200)
    await event('pause')
    assert.equal((await runtimeSnapshot()).devices[0].state, '已暂停')
    await event('stop')
    assert.equal((await runtimeSnapshot()).devices.length, 0)
    await event('tick')
    const device = (await runtimeSnapshot()).devices[0]
    assert.equal(device.state, '播放中')
    assert.equal(device.name, 'A&B')
    await event('interruption')
    assert.equal((await runtimeSnapshot()).devices.length, 0)
    const h = history('l2')
    assert.equal(h?.plays, 1)
    assert.equal(h?.interruptions, 1)
    assert.equal(h?.failures, 0)
    assert.equal(h?.firstMs, 650)
  })
  const sample = {
    vod_id: 1,
    vod_name: '测试剧',
    vod_actor: '甲,乙,甲',
    vod_director: '丙',
    vod_class: '剧情,剧情,悬疑',
    type_name: '国产剧',
    vod_play_url: '第1集$https://example.org/e1.m3u8#第2集$https://example.org/e2.m3u8',
  }
  storePage(
    db,
    5,
    [
      sample,
      {
        ...sample,
        vod_id: 2,
        vod_name: '测试电影',
        type_name: '剧情片',
        vod_play_url: '正片$https://example.org/m.mp4',
      },
    ],
    'https://example.org/',
  )
  storePage(
    db,
    6,
    [
      { ...sample, vod_play_url: 'EP02$https://example.org/other.m3u8' },
      {
        ...sample,
        vod_id: 2,
        vod_name: '测试电影',
        type_name: '剧情片',
        vod_pic: 'https://example.org/poster.jpg',
        vod_play_url: '正片$https://example.org/second.mp4',
      },
    ],
    'https://example.org/',
  )
  await t.test('点播首页精选按影片去重，允许从其他线路取海报，筛选页不返回轮播列表', async () => {
    const home = await (await call('/api/vod')).json()
    assert.equal(home.featuredMovies.length, 1)
    assert.equal(home.featuredMovies[0].name, '测试电影')
    assert.equal(home.featuredMovies[0].sources, 2)
    const search = await (await call('/api/vod?q=没有匹配的片名&page=2')).json()
    assert.equal(search.total, 0)
    assert.deepEqual(search.featuredMovies, home.featuredMovies)
    for (const query of ['category=电影', 'page=2', 'ids=none']) {
      const filtered = await (await call('/api/vod?' + query)).json()
      assert.equal(filtered.featuredMovies, undefined)
    }
  })
  const a = await login(),
    b = await login()
  const admin = await call('/api/admin/login', { username: 'admin', password: password('admin') })
  const cookie = admin.headers.get('set-cookie')!.split(';')[0]
  const account = (p: object) => call('/api/admin/viewers', p, '', cookie)
  const prefix = '/emby/Users/' + a.User.Id + '/Items'
  await t.test('Infuse 登录后可按视图 ID 匹配虚拟媒体库，两种路径均需观看账号', async () => {
    const headers = { 'X-Emby-Authorization': 'Emby Client="Infuse", Token="' + a.AccessToken + '"' }
    const views = await (await fetch(base + '/Users/' + a.User.Id + '/Views', { headers })).json()
    assert.equal(views.Items.length, 6)
    for (const path of ['/Library/VirtualFolders', '/emby/Library/VirtualFolders']) {
      assert.equal((await fetch(base + path)).status, 401)
      const response = await fetch(base + path, { headers })
      assert.equal(response.status, 200)
      const folders = await response.json()
      assert(Array.isArray(folders))
      assert.equal(folders.length, views.Items.length)
      for (const [i, folder] of folders.entries()) {
        const view = views.Items[i]
        assert.equal(folder.Id, view.Id)
        assert.equal(folder.ItemId, view.Id)
        assert.equal(folder.Name, view.Name)
        assert.equal(folder.CollectionType, view.CollectionType)
        assert.deepEqual(folder.Locations, [])
      }
    }
  })
  await t.test('登录与角色隔离，Emby 兼容两种前缀和令牌格式', async () => {
    assert.equal((await call('/Items')).status, 401)
    assert.equal((await call('/api/admin/viewers', { action: 'add' }, a.AccessToken)).status, 401)
    assert.equal(
      (await call('/Users/AuthenticateByName', { Username: 'admin', Pw: password('admin') })).status,
      401,
    )
    assert.equal((await (await call('/System/Info/Public')).json()).Id, serverId)
    assert.equal(
      (await (await call('/Users/' + a.User.Id + '/Views?api_key=' + b.AccessToken)).json()).Items.length,
      6,
    )
    assert.equal(
      (
        await fetch(base + '/emby/Users/Me', {
          headers: { Authorization: 'Emby Token="' + a.AccessToken + '"' },
        })
      ).status,
      200,
    )
    assert.notEqual(a.AccessToken, b.AccessToken)
    assert.equal((await account({ action: 'add', name: 'guest', password: 'test-pass-123' })).status, 200)
  })
  const other = await login('guest', 'test-pass-123')
  await t.test('Infuse 打开电影分类时列表带首选播放文件，详情与播放接口保留所有线路', async () => {
    const headers = { 'X-Emby-Authorization': 'Emby Client="Infuse", Token="' + a.AccessToken + '"' }
    const get = async (path: string) => (await fetch(base + path, { headers })).json()
    const views = await get('/Users/' + a.User.Id + '/Views')
    const movies = views.Items.find((v: { CollectionType: string }) => v.CollectionType === 'movies')
    const query = '?ParentId=' + movies.Id + '&Limit=50&StartIndex=0'
    const path = '/Users/' + a.User.Id + '/Items'
    assert.equal((await fetch(base + path + query)).status, 401)
    const page = await get(path + query)
    assert.equal(page.TotalRecordCount, 1)
    assert.equal(page.StartIndex, 0)
    const movie = page.Items[0]
    assert.equal(movie.Type, 'Movie')
    assert.equal(movie.MediaSources?.length, 1)
    const all = (await get('/Items/' + movie.Id + '/PlaybackInfo')).MediaSources
    assert.equal(all.length, 2)
    assert.deepEqual(movie.MediaSources[0], all[0])
    assert.equal(movie.Path, all[0].Path)
    assert.equal(movie.Container, all[0].Container)
    assert.deepEqual(movie.MediaStreams, all[0].MediaStreams)
    assert.equal((await get(path + '/' + movie.Id)).MediaSources.length, 2)
    assert.equal((await get(prefix + query)).Items[0].Path, movie.Path)
    assert.equal((await get(path + '?IncludeItemTypes=Series')).Items[0].MediaSources, undefined)
    const simple = await (await call(prefix + query, undefined, a.AccessToken)).json()
    assert.equal(simple.Items[0].MediaSources, undefined)
  })
  await t.test('VidHub 电影详情展示默认文件，保留全部播放选项', async () => {
    const headers = { 'X-Emby-Token': a.AccessToken, 'User-Agent': 'VidHub' }
    const get = async (path: string) => (await fetch(base + path, { headers })).json()
    const movies = await get(prefix + '?IncludeItemTypes=Movie')
    const id = movies.Items[0].Id
    assert.equal((await get(prefix + '/' + id)).MediaSources.length, 1)
    assert.equal((await get('/emby/Items/' + id + '/PlaybackInfo')).MediaSources.length, 2)
    assert.equal(
      (await (await call(prefix + '/' + id, undefined, a.AccessToken)).json()).MediaSources.length,
      2,
    )
  })
  await t.test('VidHub 剧集详情提供不重复的演职员和类型标识', async () => {
    const shows = await (await call(prefix + '?IncludeItemTypes=Series', undefined, a.AccessToken)).json()
    const r = await fetch(base + prefix + '/' + shows.Items[0].Id, {
      headers: { 'X-Emby-Token': a.AccessToken, 'User-Agent': 'VidHub' },
    })
    const data = await r.json()
    assert.equal(data.People.length, 3)
    assert.equal(data.GenreItems.length, 2)
    for (const rows of [data.People, data.GenreItems]) {
      assert.equal(new Set(rows.map((s: any) => s.Id)).size, rows.length)
      assert(rows.every((s: any) => s.Name && s.Id))
    }
  })
  await t.test('Infuse 无后缀 stream 返回可定位的 TS，指定 HLS 时仍可读取清单', async () => {
    const headers = { 'X-Emby-Authorization': 'Emby Client="Infuse", Token="' + a.AccessToken + '"' }
    const get = async (path: string) => (await fetch(base + path, { headers })).json()
    const shows = await get(prefix + '?IncludeItemTypes=Series')
    const episodes = await get('/Shows/' + shows.Items[0].Id + '/Episodes')
    const id = episodes.Items[1].Id
    const info = await get('/Items/' + id + '/PlaybackInfo?UserId=' + a.User.Id)
    const selected = info.MediaSources[1]
    const path = '/Videos/' + id + '/stream?MediaSourceId=' + selected.Id
    assert.equal((await fetch(base + path)).status, 401)
    const read = async (Range: string) => fetch(base + path, { headers: { ...headers, Range } })
    const direct = await read('bytes=0-187')
    assert.equal(direct.status, 206)
    assert.equal(direct.headers.get('content-type'), 'video/mp2t')
    assert.deepEqual(Buffer.from(await direct.arrayBuffer()), ts)
    const size = Number(direct.headers.get('content-range')!.split('/')[1])
    const tail = await read('bytes=-12')
    assert.equal(tail.headers.get('content-range'), `bytes ${size - 12}-${size - 1}/${size}`)
    assert.equal((await tail.arrayBuffer()).byteLength, 12)
    assert.equal((await read('bytes=' + size + '-')).status, 416)
    assert.deepEqual(upstream, ['https://example.org/other.m3u8', 'https://example.org/seg.ts'])
    upstream.length = 0
    const r = await fetch(base + path.replace('/stream?', '/stream.m3u8?'), {
      headers: { ...headers, Range: 'bytes=0-' },
    })
    assert.equal(r.status, 206)
    assert.match(r.headers.get('content-type')!, /mpegurl/)
    const segment = (await r.text()).split('\n').find((line) => line.startsWith('/media/'))
    assert(segment)
    assert.deepEqual(Buffer.from(await (await fetch(new URL(segment, r.url))).arrayBuffer()), ts)
    assert.deepEqual(upstream, ['https://example.org/other.m3u8', 'https://example.org/seg.ts'])
  })
  await t.test('剧集多源、播放回报、用户隔离、Web 续播及完播清理', async () => {
    const get = async (path: string, token = a.AccessToken) => (await call(path, undefined, token)).json()
    const s = await get(prefix + '?IncludeItemTypes=Series&SearchTerm=' + encodeURIComponent('测试'))
    assert.equal(s.TotalRecordCount, 1)
    const episodes = await get('/Shows/' + s.Items[0].Id + '/Episodes')
    assert.equal(episodes.Items.length, 2)
    const id = episodes.Items[1].Id
    const play = await (
      await call('/emby/Items/' + id + '/PlaybackInfo', { UserId: a.User.Id }, a.AccessToken)
    ).json()
    assert.equal(play.MediaSources.length, 2)
    assert(play.MediaSources.every((l: any) => l.Path.startsWith(base + '/media/')))
    const body = {
      ItemId: id,
      MediaSourceId: play.MediaSources[1].Id,
      PositionTicks: 123000000,
      RunTimeTicks: 6000000000,
    }
    assert.equal((await call('/Sessions/Playing/Progress', body, a.AccessToken)).status, 204)
    assert.equal(
      (await get(prefix + '/Resume', b.AccessToken)).Items[0].UserData.PlaybackPositionTicks,
      body.PositionTicks,
    )
    assert.equal((await call(prefix + '/Resume', undefined, other.AccessToken)).status, 403)
    assert.equal((await get('/Items/Resume', other.AccessToken)).TotalRecordCount, 0)
    const web = (await call('/api/viewer/login', { username: 'home', password: password('viewer') })).headers
      .get('set-cookie')!
      .split(';')[0]
    const h = await (await call('/api/viewer/history', undefined, '', web)).json()
    const film = id.slice(0, 24)
    assert.equal(h.history[film].time, 12.3)
    assert.equal(h.history[film].episode, 'n2')
    assert.equal(
      (await call('/api/viewer/progress', { ...h.history[film], film, time: 80, viewer: a.User.Id }, '', web))
        .status,
      204,
    )
    assert.equal((await get(prefix + '/' + id)).UserData.PlaybackPositionTicks, 800000000)
    await call('/Sessions/Playing/Stopped', { ...body, PlayedToEnd: true }, b.AccessToken)
    assert.equal((await get(prefix + '/Resume')).TotalRecordCount, 0)
    assert.equal((await get(prefix + '/' + id)).UserData.Played, true)
  })
  await t.test('手机成片可在网页和 Emby 直接播放，暂停跨过到期时间，最后一台退出才回收', async () => {
    const headers = { 'X-Emby-Token': a.AccessToken }
    const get = async (path: string) => (await fetch(base + path, { headers })).json()
    const shows = await get(prefix + '?IncludeItemTypes=Series')
    const id = (await get('/Shows/' + shows.Items[0].Id + '/Episodes')).Items[1].Id
    const film = id.slice(0, 24)
    const path = [...downloadOptions(db, film).values()].find((v) => v.source === 6)!.path
    const job = await (await call('/api/phone-downloads', { film, path })).json()
    const ticket = '/api/phone-downloads/' + job.token
    assert.equal((await get(ticket)).state, 'ready')
    const detail = await get('/api/vod/' + film)
    const local = detail.routes[1].episodes[0].local
    assert.match(local, /^\/media\/v\d+-\d+-\d+\.p[a-f0-9]{24}\.mp4$/)
    const info = await get('/Items/' + id + '/PlaybackInfo')
    const source = info.MediaSources[0]
    assert.equal(source.DirectStreamUrl, local)
    assert.equal(source.Container, 'mp4')
    assert.match(await (await fetch(base + '/Videos/' + id + '/master.m3u8', { headers })).text(), /EXTM3U/)
    for (const secret of [job.token, tmp, 'example.org', '/api/phone-downloads'])
      assert.ok(!JSON.stringify([detail, info]).includes(secret))
    db.exec('UPDATE sources SET enabled=0 WHERE id=6')
    assert.equal((await call(local)).status, 404)
    db.exec('UPDATE sources SET enabled=1 WHERE id=6')
    upstream.length = 0
    now += 48 * 3600000 - 30000
    const event = (kind: string) => call('/api/playback/event', { path: local, id: '0123456789abcdef', kind })
    const emby = (suffix: string) =>
      call(
        '/Sessions/Playing' + suffix,
        { ItemId: id, MediaSourceId: source.Id, PlaySessionId: info.PlaySessionId, PositionTicks: 0 },
        a.AccessToken,
      )
    assert.equal(await (await call(local + '?play=0123456789abcdef')).text(), 'phone-video')
    assert.ok((await event('playing')).ok)
    assert.equal((await emby('')).status, 204)
    assert.equal((await call(ticket + '/cancel', {})).status, 409)
    now += 60000
    assert.equal((await call(ticket)).status, 404)
    assert.ok((await event('pause')).ok)
    assert.equal((await emby('/Progress')).status, 204)
    assert.ok((await event('stop')).ok)
    now += 9 * 60000
    assert.equal(
      (await call('/Sessions/Playing/Ping', { PlaySessionId: info.PlaySessionId }, a.AccessToken)).status,
      204,
    )
    now += 9 * 60000
    const seek = await fetch(base + '/Videos/' + id + '/stream?PlaySessionId=' + info.PlaySessionId, {
      headers: { ...headers, Range: 'bytes=0-4' },
    })
    assert.equal(seek.status, 206)
    assert.equal(await seek.text(), 'phone')
    assert.deepEqual(upstream, [])
    assert.equal((await emby('/Stopped')).status, 204)
    assert.equal((await call(local)).status, 404)
    assert.equal((await get('/api/vod/' + film)).routes[1].episodes[0].local, undefined)
  })
  await t.test('仅用播放器读取 MP4，分段请求间保留临时成片，失联十分钟后回收', async () => {
    const film = String(db.prepare("SELECT film FROM vod WHERE name='测试剧'").get()!.film)
    const path = [...downloadOptions(db, film).values()][0].path
    const job = await (await call('/api/phone-downloads', { film, path })).json()
    const local = (await (await call('/api/vod/' + film)).json()).routes[0].episodes[0].local
    assert.equal((await fetch(base + local, { method: 'HEAD' })).headers.get('content-length'), '11')
    assert.equal((await fetch(base + local, { headers: { Range: 'bytes=11-' } })).status, 416)
    now += 48 * 3600000 - 30000
    assert.equal(await (await fetch(base + local, { headers: { Range: 'bytes=0-4' } })).text(), 'phone')
    now += 9 * 60000
    assert.equal((await call('/api/phone-downloads/' + job.token)).status, 404)
    assert.equal(await (await fetch(base + local, { headers: { Range: 'bytes=6-' } })).text(), 'video')
    now += 11 * 60000
    assert.equal((await call(local)).status, 404)
  })
  await t.test('局域网和 Emby 优先读取备用线路已下载的同集成片，支持并发拖动，停用后收回', async () => {
    const headers = { 'X-Emby-Token': a.AccessToken }
    const get = async (path: string) => (await fetch(base + path, { headers })).json()
    const shows = await get(prefix + '?IncludeItemTypes=Series')
    const episodes = '/Shows/' + shows.Items[0].Id + '/Episodes'
    const id = (await get(episodes)).Items[1].Id
    const film = id.slice(0, 24)
    const path = [...downloadOptions(db, film).values()].find((v) => v.source === 6)!.path
    const temp = await (await call('/api/phone-downloads', { film, path })).json()
    const fallback = (await get('/api/vod/' + film)).routes[1].episodes[0].local
    assert.ok(fallback.includes('.p'))
    app.locals.allowQueue = true
    const added = await (await call('/api/downloads', { action: 'add', film, paths: [path] })).json()
    const job = added.jobs[0]
    for (let i = 0; i < 50; i++) {
      if ((await get('/api/downloads')).jobs[0].state === 'done') break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    app.locals.allowQueue = false
    upstream.length = 0
    const detail = await get('/api/vod/' + film)
    const local = detail.routes[1].episodes[0].local
    assert.ok(local?.startsWith('/media/') && local.endsWith('.mp4'))
    assert.equal(detail.routes[0].episodes[0].local, undefined)
    for (const secret of [job.id, job.file, tmp, 'example.org', '/api/downloads'])
      assert.ok(!JSON.stringify(detail).includes(secret))
    assert.equal((await call('/api/downloads/' + job.id + '/play')).status, 403)
    const play = await get('/Items/' + id + '/PlaybackInfo')
    assert.equal(play.MediaSources[0].DirectStreamUrl, local)
    assert.equal(play.MediaSources[0].Container, 'mp4')
    assert.equal((await get(episodes)).Items[1].Path, base + local)
    const stream = '/Videos/' + id + '/stream'
    assert.equal((await fetch(base + stream)).status, 401)
    const [first, last] = await Promise.all([
      fetch(base + local, { headers: { Range: 'bytes=0-4' } }),
      fetch(base + stream, { headers: { ...headers, Range: 'bytes=-5' } }),
    ])
    assert.equal(first.status, 206)
    assert.equal(first.headers.get('content-range'), 'bytes 0-4/11')
    assert.equal(first.headers.get('content-type'), 'video/mp4')
    assert.equal(await first.text(), 'saved')
    assert.equal(await last.text(), 'video')
    assert.equal((await fetch(base + local, { headers: { Range: 'bytes=11-' } })).status, 416)
    assert.equal((await fetch(base + local, { method: 'HEAD' })).headers.get('content-length'), '11')
    db.exec('UPDATE sources SET enabled=0 WHERE id=6')
    assert.equal((await call(local)).status, 404)
    assert.deepEqual(upstream, [])
    db.exec('UPDATE sources SET enabled=1 WHERE id=6')
    await rm(join(tmp, 'downloads', job.file))
    assert.equal((await call(local)).status, 404)
    assert.equal((await get('/api/vod/' + film)).routes[1].episodes[0].local, fallback)
    assert.equal((await call('/api/phone-downloads/' + temp.token + '/cancel', {})).status, 204)
    assert.equal((await get('/api/vod/' + film)).routes[1].episodes[0].local, undefined)
    assert.match(await (await call(path)).text(), /EXTM3U/)
  })
  await t.test('删除观看记录只清除当前账号指定影片的全部分集进度', async (t) => {
    const web = async (username: string, pass: string) =>
      (await call('/api/viewer/login', { username, password: pass })).headers.get('set-cookie')!.split(';')[0]
    const home = await web('home', password('viewer'))
    const guest = await web('guest', 'test-pass-123')
    const film = String(db.prepare("SELECT film FROM vod_titles WHERE name='测试剧'").get()!.film)
    const movie = String(db.prepare("SELECT film FROM vod_titles WHERE name='测试电影'").get()!.film)
    const save = async (cookie: string, viewer: string, film: string, episode: string) => {
      const data = { viewer, film, episode, time: 15, duration: 100 }
      assert.equal((await call('/api/viewer/progress', data, '', cookie)).status, 204)
    }
    await save(home, a.User.Id, film, 'n1')
    await save(home, a.User.Id, film, 'n2')
    await save(home, a.User.Id, movie, 'main')
    t.after(() => {
      db.prepare('DELETE FROM viewer_progress WHERE viewer=?').run(other.User.Id)
    })
    await save(guest, other.User.Id, film, 'n1')
    const path = '/api/viewer/history/delete'
    const data = { viewer: a.User.Id, film }
    assert.equal((await call(path, data)).status, 401)
    assert.equal((await call(path, data, '', guest)).status, 400)
    assert.equal((await call(path, { ...data, film: '' }, '', home)).status, 400)
    const rejected: Record<string, string>[] = [{}, { 'X-TVHub': '1', Origin: 'http://example.org' }]
    for (const headers of rejected) {
      const response = await fetch(base + path, {
        method: 'POST',
        headers: { ...headers, cookie: home, 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
      assert.equal(response.status, 403)
    }
    const count = () =>
      db.prepare('SELECT count(*) n FROM viewer_progress WHERE viewer=? AND film=?').get(a.User.Id, film)!.n
    assert.equal(count(), 2)
    const result = await call(path, data, '', home)
    assert.equal(result.status, 200)
    assert.deepEqual(Object.keys((await result.json()).history), [movie])
    assert.equal(count(), 0)
    const history = async (cookie: string) =>
      (await (await call('/api/viewer/history', undefined, '', cookie)).json()).history
    assert.deepEqual(Object.keys(await history(home)), [movie])
    assert.equal((await history(guest))[film].time, 15)
  })
  await t.test('重置密码和删除账号即时撤销会话', async () => {
    await account({ action: 'reset', id: a.User.Id, password: 'new-pass-123' })
    assert.equal((await call('/Users/Me', undefined, a.AccessToken)).status, 401)
    assert.equal((await call('/Users/Me', undefined, b.AccessToken)).status, 401)
    const fresh = await login('home', 'new-pass-123')
    await account({ action: 'delete', id: fresh.User.Id })
    assert.equal((await call('/Users/Me', undefined, fresh.AccessToken)).status, 401)
    assert.equal(db.prepare('select count(*) n from viewer_progress').get()?.n, 0)
  })
})
