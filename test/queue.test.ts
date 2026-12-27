import { rm } from 'node:fs/promises'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { listenOnLoopback } from './helpers/listen.ts'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import express from 'express'
import { installDownloads } from '../src/downloads.ts'
import { downloadOptions, resolveDownload } from '../src/download-catalog.ts'
import { defaults } from '../src/bandwidth.ts'
import { safeName, subfolder, libraryPath } from '../src/download-files.ts'

function library() {
  const db = new DatabaseSync(':memory:')
  db.exec(
    "CREATE TABLE sources(id INTEGER PRIMARY KEY,title TEXT,enabled INTEGER);INSERT INTO sources VALUES(1,'主来源',1),(2,'备用',1),(3,'不同版本',1);CREATE TABLE vod(id INTEGER PRIMARY KEY,film TEXT,name TEXT,routes TEXT,category TEXT,source INTEGER,year TEXT); CREATE VIEW vod_visible AS SELECT * FROM vod",
  )
  const update = (source: number, count: number, code = '正片', token = 'original') => {
    const rows = [
      {
        code,
        episodes: Array.from({ length: count }, (_, i) => ({
          key: 'n' + (i + 1),
          label: '第' + (i + 1) + '集',
          url: 'https://route' + source + '.invalid/' + i + '.mp4?token=' + token,
        })),
      },
    ]
    db.prepare("INSERT OR REPLACE INTO vod VALUES(?,'movie','测试剧第2季',?,'电视剧',?,'2026')").run(
      source,
      JSON.stringify(rows),
      source,
    )
  }
  update(1, 4)
  update(2, 3)
  update(3, 4, '粤语加长版')
  return { db, update }
}
const path = (i: number) => '/media/v1-0-' + i + '.mp4'
type Job = {
  id: string
  state: string
  path: string
  file: string
  limitKB: number
  error: string
  retryAt: number
}
async function queue(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tvhub-queue-'))
  const { db, update } = library()
  const app = express()
  app.use((_req, res, next) => {
    res.locals.local = true
    next()
  })
  let offline = false
  const calls: string[] = []
  let duration = 100
  const store = installDownloads(app, db, dir, async (url, _work, out, signal, progress) => {
    calls.push(url)
    if (offline) throw Error('ENETUNREACH')
    if (url.includes('route1.invalid/2')) throw Error('HTTP 410')
    await delay(duration, null, { signal })
    writeFileSync(out, 'fixture')
    progress({ bytes: 7, done: 1, total: 1, merging: false }, 7)
    return 7
  })
  const server = await listenOnLoopback(app)
  const address = server.address()
  assert(address && typeof address === 'object')
  const url = 'http://127.0.0.1:' + address.port + '/api/downloads'
  const post = async (body?: object, expected = 200) => {
    const r = await fetch(
      url,
      body
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-TVHub': '1' },
            body: JSON.stringify(body),
          }
        : undefined,
    )
    const json = await r.json()
    assert.equal(r.status, expected, json.error)
    return json as { jobs: Job[]; follows: { film: string }[]; scheduled: boolean; settings: typeof defaults }
  }
  const finish = async (condition: (jobs: Job[]) => boolean) => {
    for (let i = 0; i < 100; i++) {
      const { jobs } = await post()
      if (condition(jobs)) return jobs
      await delay(25)
    }
    throw Error('下载状态未更新')
  }
  t.after(async () => {
    try {
      const pending = (await post()).jobs.filter((j) => j.state !== 'done').map((j) => j.id)
      if (pending.length) await post({ action: 'remove', ids: pending })
    } finally {
      server.close()
      store.close()
      db.close()
      await rm(dir, { force: true, recursive: true, maxRetries: 8, retryDelay: 125 })
    }
  })
  return {
    update,
    db,
    url,
    dir,
    post,
    finish,
    store,
    calls,
    network: (on: boolean) => {
      offline = !on
    },
    speed: (ms: number) => {
      duration = ms
    },
  }
}
test('批量限速、夜间跨天等待、排序、暂停恢复与取消，子目录和同名分集隔离', async (t) => {
  const { post, dir, calls, speed, finish } = await queue(t)
  const now = new Date().getHours()
  const settings = {
    ...defaults,
    root: dir,
    folder: '测试视频',
    night: true,
    startHour: (now + 5) % 24,
    endHour: (now + 8) % 24,
    parallel: 1,
    limitKB: 2048,
  }
  await post({ action: 'settings', value: { ...settings, folder: '../..' } }, 400)
  await post({ action: 'settings', value: { ...settings, root: tmpdir() } }, 400)
  await post({ action: 'settings', value: settings })
  const q = await post({ action: 'add', film: 'movie', paths: [path(0), path(1), path(3)] })
  assert.equal(q.scheduled, true)
  assert.equal(calls.length, 0)
  const ids = q.jobs.map((j) => j.id)
  assert.ok(q.jobs.every((j) => j.file.startsWith(join('测试视频', '电视剧')) && j.file.includes('S02E')))
  await post({ action: 'limit', ids, value: 150 })
  const sorted = await post({ action: 'top', id: ids[2] })
  assert.equal(sorted.jobs[0].id, ids[2])
  assert.ok(sorted.jobs.every((j) => j.limitKB === 150))
  const changed = await post({ action: 'down', id: ids[2] })
  assert.equal(changed.jobs[1].id, ids[2])
  await post({ action: 'pause', ids })
  speed(600)
  await post({ action: 'settings', value: { ...settings, night: false } })
  assert.equal(calls.length, 0)
  await post({ action: 'resume', ids })
  await finish((jobs) => jobs[0].state === 'downloading')
  assert.equal(calls.length, 1)
  const removed = await post({ action: 'remove', ids })
  assert.equal(removed.jobs.length, 0)
  assert.equal(calls.length, 1, '批量取消过程中不应启动其余待取消任务')
})
test('断网后进入自动重试，手动恢复会重新解析同一集的签名及可用备用线路', async (t) => {
  const { post, network, finish, calls, update, store, dir, url } = await queue(t)
  network(false)
  await post({ action: 'add', film: 'movie', paths: [path(0)] })
  const [item] = await finish((jobs) => jobs[0].state === 'waiting')
  assert.ok(item.retryAt > Date.now())
  network(true)
  update(1, 4, '正片', 'new')
  await post({ action: 'resume', id: item.id })
  await finish((jobs) => jobs[0].state === 'done')
  assert.match(calls.at(-1)!, /token=new$/)
  const saved = store.savedPaths('movie').get(path(0))!
  assert.equal(store.playbackFile(saved.slice('/media/'.length)), realpathSync(join(dir, item.file)))
  const r = await fetch(url + '/' + item.id + '/play', { headers: { Range: 'bytes=2-4' } })
  assert.equal(r.status, 206)
  assert.equal(await r.text(), 'xtu')
  await post({ action: 'remove', id: item.id })
  assert.equal(store.playbackFile(saved.slice('/media/'.length)), undefined)
  assert.equal(readFileSync(join(dir, item.file), 'utf8'), 'fixture')
  await post({ action: 'add', film: 'movie', paths: [path(2)] })
  const [failure] = await finish((jobs) => jobs[0].state === 'failed')
  await post({ action: 'alternate', id: failure.id })
  const [other] = await finish((jobs) => jobs[0].state === 'done')
  assert.equal(other.path, '/media/v2-0-2.mp4')
})
test('追剧只接收已选择线路之后新出现的集，不补用户未选的往期集，取消追剧后停止添加', async (t) => {
  const { post, finish, update, calls } = await queue(t)
  await post({ action: 'follow', film: 'movie', paths: [path(0)] })
  await finish((jobs) => jobs[0].state === 'done')
  update(1, 6)
  const q = await post({ action: 'scan' })
  assert.equal(q.follows.length, 1)
  assert.deepEqual(
    q.jobs.map((j) => j.path),
    [path(0), path(4), path(5)],
  )
  await post({ action: 'scan' })
  await finish((jobs) => jobs.every((j) => j.state === 'done'))
  assert.equal(calls.length, 3)
  await post({ action: 'unfollow', film: 'movie' })
  update(1, 7)
  assert.equal((await post({ action: 'scan' })).jobs.length, 3)
})
test('无匹配版时不串集，保留集号，目录名避开 Windows 设备名和越界路径', (t) => {
  const { db, update } = library()
  t.after(() => db.close())
  const original = downloadOptions(db, 'movie').get(path(3))!
  update(1, 2)
  const list = downloadOptions(db, 'movie')
  assert.throws(() => resolveDownload(list, original, true), /匹配/)
  assert.throws(() => resolveDownload(list, original), /已变化/)
  assert.throws(() => subfolder('x/../y'))
  assert.throws(() => subfolder('x/./y'))
  assert.equal(safeName('CON'), '_CON')
  assert.ok(
    libraryPath({ ...original, category: '电影' }, 'aabbccdd', '').endsWith(
      '测试剧第2季 (2026) [aabbccdd].mp4',
    ),
  )
})
test('手机只复用同集同版的已完成文件，签名轮换不重复下载，换集或换线不会串片', async (t) => {
  const { post, db, update, finish, store, dir, calls } = await queue(t)
  await post({ action: 'add', film: 'movie', paths: [path(0)] })
  const [done] = await finish((jobs) => jobs[0].state === 'done')
  const select = (p = path(0)) => downloadOptions(db, 'movie').get(p)!
  const file = join(dir, done.file)
  assert.equal(store.completedFile(select()), realpathSync(file))
  update(1, 4, '正片', 'rotated')
  assert.equal(store.completedFile(select()), realpathSync(file))
  const key = store.savedPaths('movie').get(path(0))!.slice('/media/'.length)
  assert.equal(store.playbackFile(key), realpathSync(file))
  assert.equal(store.playbackFile(key.replace('v1-0-0', 'v1-0-1')), undefined)
  update(1, 4, '粤语加长版', 'rotated')
  assert.equal(store.playbackFile(key), undefined)
  update(1, 4, '正片', 'rotated')
  assert.equal(store.completedFile(select(path(1))), undefined)
  assert.equal(store.completedFile(select('/media/v2-0-0.mp4')), undefined)
  assert.equal(store.completedFile(select('/media/v3-0-0.mp4')), undefined)
  assert.equal(calls.length, 1)
  writeFileSync(file, 'bad')
  assert.equal(store.playbackFile(key), undefined)
  assert.equal(store.savedPaths('movie').size, 0)
  await rm(file)
  assert.equal(store.completedFile(select()), undefined)
})
