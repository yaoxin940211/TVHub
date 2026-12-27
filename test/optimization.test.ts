import { vodWaitMs } from '../src/playback/vod-wait.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { Response } from 'undici'
import { mergeSchedule, cleanChannel, recheckDelay } from '../src/health.ts'
import {
  rank,
  emptyHealth,
  record,
  compatible,
  versionOf,
  episodeIssues,
  labelQuality,
} from '../src/quality.ts'
import { parseList } from '../src/parse.ts'
import { shareMedia } from '../src/shared-fetch.ts'
import { subscriptions, guideSuggestions } from '../src/subscriptions.ts'
import { Bandwidth, defaults, settingsFor, allowedTime } from '../src/bandwidth.ts'
import { pressure, session } from '../src/runtime.ts'
import { bufferTarget, defaultBuffer } from '../src/vod-buffer.ts'
import { measure, warmed } from '../src/measure.ts'
import { choices, defaultEpisode } from '../src/vod-selection.ts'
import { initVod, storePage, PageScheduler } from '../src/vod.ts'
import type { Source } from '../src/vod-client.ts'

const base = 'https://test.invalid/sample.m3u8'
const signal = () => new AbortController().signal

test('健康评分根据近期成功、卡顿、首帧和解码能力选线，用户可切换画质偏好', () => {
  const now = Date.now()
  const live = emptyHealth()
  record(live, 'playing', now, 400, 1080)
  const before = rank({ health: live })
  assert.ok(before > rank({ elapsed: 2300, height: 360 }))
  record(live, 'stall', now + 1)
  record(live, 'failure', now + 2)
  record(live, 'switch', now + 2)
  record(live, 'interruption', now + 3)
  assert.equal(live.failures, 1)
  assert.equal(live.interruptions, 1)
  assert.equal(live.switches, 1)
  assert.equal(live.stalls, 1)
  assert.ok(rank({ health: live }, 'balanced', true, now + 5) < before)
  assert.ok(rank({ height: 2160, codec: 'hevc' }, 'quality', false) < rank({ height: 720 }))
  assert.ok(rank({ local: true }) > rank({ height: 2160, elapsed: 10 }))
  const temporary = rank({ local: true, temporary: true })
  assert.ok(rank({ local: true }) > temporary && temporary > rank({ cached: 1, height: 2160 }))
  const fast = { height: 720, elapsed: 300 },
    high = { height: 2160, elapsed: 1800 }
  assert.ok(rank(fast, 'smooth') > rank(high, 'smooth'))
  assert.ok(rank(fast, 'quality') < rank(high, 'quality'))
  assert.equal(labelQuality(2160, 'hevc', true), '4K · HEVC · HDR')
})
test('同集切换排除预告、花絮、语言、时长与剪辑冲突，手动列表保留缺集提示', () => {
  const route = (id: string, label: string, key = 'n2'): Source => ({
    id,
    name: id,
    episodes: [{ key, label, path: id + '.m3u8' }],
  })
  const items = [
    route('a', '正片国语'),
    route('b', '粤语'),
    route('c', '正片国语'),
    route('d', '预告'),
    route('e', '国语花絮'),
    route('f', '导演剪辑国语'),
    route('g', '国语', 'n3'),
    route('h', '国语'),
  ]
  const results = { 'h.m3u8': { ok: true, ms: 1, seconds: 500 } }
  assert.deepEqual(
    choices(items, items[0], items[0].episodes[0], results, { duration: 3000, skip: new Set(['a']) }).map(
      (c) => c.source.id,
    ),
    ['c'],
  )
  assert.equal(choices(items, items[0], items[0].episodes[0], results, { all: true }).length, 7)
  assert.equal(
    defaultEpisode({ ...items[3], episodes: [...items[3].episodes, ...items[0].episodes] }).path,
    'a.m3u8',
  )
  assert.ok(!compatible(versionOf('英语原声'), versionOf('日语原声')))
  assert.ok(!compatible(versionOf('CAM'), versionOf('HD高清')))
  assert.ok(!compatible(versionOf('加长版'), versionOf('原声')))
  assert.ok(compatible(versionOf('高清'), versionOf('4k HDR'), 1000, 1020))
  assert.deepEqual(episodeIssues(['n2', 'n1', 'n4', 'n4-3'].map((key) => ({ key }))), {
    missing: [3],
    duplicates: 1,
    unsorted: true,
  })
})
test('导入批次可混合直播、节目单、点播，验证整批输入并提取可选节目单', () => {
  assert.deepEqual(
    subscriptions(
      '直播,列表,https://test.invalid/a.m3u\n节目单,节目,https://test.invalid/a.xml.gz\n点播,剧集,https://test.invalid/vod/\nhttps://test.invalid/b.m3u\nhttps://test.invalid/b.m3u',
    ).map((s) => s.kind),
    ['list', 'epg', 'vod', 'list'],
  )
  assert.throws(
    () => subscriptions('https://test.invalid/a.m3u\n直播,内网,http://127.0.0.1/list.m3u'),
    /第 2 行/,
  )
  assert.throws(() => subscriptions('未知,测试,https://test.invalid/a'), /格式/)
  assert.throws(() => subscriptions(Array.from({ length: 31 }, (_, i) => base + i).join('\n')), /30/)
  const header =
    '#EXTM3U x-tvg-url="https://test.invalid/all.xml,https://test.invalid/common.xml,http://localhost:80/a" url-tvg="https://test.invalid/all.xml"\n'
  assert.deepEqual(guideSuggestions(header), [
    'https://test.invalid/all.xml',
    'https://test.invalid/common.xml',
  ])
  const [station] = parseList(
    header + '#EXTINF:-1 tvg-id="c" tvg-logo="/logo.png",上海东方卫视 HD\n' + base,
    base,
  )
  assert.equal(station.name, '东方卫视')
  assert.equal(station.logo, 'https://test.invalid/logo.png')
  assert.equal(station.tvg, 'c')
})
test('节目单优先精确标识，其他来源只补空档，频繁收看与多次失败的复查间隔不同', () => {
  assert.equal(cleanChannel('CCTV5PLUS 体育赛事'), 'CCTV-5+')
  assert.equal(cleanChannel('中央电视台1套 综合'), 'CCTV-1')
  const items = [
    { start: 3, end: 5, title: '命中标识' },
    { start: 4, end: 7, title: '重叠' },
    { start: 0, end: 3, title: '上一期' },
    { start: 5, end: 8, title: '下一期' },
  ]
  assert.deepEqual(
    mergeSchedule([...items, ...items]).map((i) => i.title),
    ['上一期', '命中标识', '下一期'],
  )
  const minute = 60000
  assert.equal(recheckDelay('', 0, true), 20 * minute)
  assert.equal(recheckDelay('', 0), 120 * minute)
  assert.equal(recheckDelay('超时', 1), 10 * minute)
  assert.equal(recheckDelay('HTTP 404', 2), 1440 * minute)
  assert.ok(recheckDelay('超时', 6) > 1440 * minute)
})
test('采集只为实际发生变化的片目产生更新和计数', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(
    'CREATE TABLE sources(id INTEGER PRIMARY KEY,title TEXT,kind TEXT,address TEXT,count INTEGER DEFAULT 0)',
  )
  initVod(db)
  const entry = { vod_id: 3, vod_name: '合成片', type_name: '剧情片', vod_play_url: '正片$' + base }
  const put = (change: object = {}) => storePage(db, 1, [{ ...entry, ...change }], base)
  assert.deepEqual(put(), { added: 1, changed: 0, removed: 0 })
  assert.deepEqual(put(), { added: 0, changed: 0, removed: 0 })
  assert.deepEqual(put({ vod_actor: '示例演员' }), { added: 0, changed: 1, removed: 0 })
  assert.deepEqual(put({ vod_play_url: '' }), { added: 0, changed: 0, removed: 1 })
  assert.equal(db.prepare('SELECT count FROM sources WHERE id=1').get()?.count, 0)
})
test('相同请求复用在途数据和已到前缀，取消一端不影响其他设备，不同范围独立', async () => {
  let calls = 0
  const get = shareMedia(async (_url, signal, range) => {
    calls++
    async function* chunks() {
      yield Buffer.from('abc')
      await wait(35, null, { signal })
      yield Buffer.from(range || 'def')
    }
    return new Response(chunks())
  })
  const c = new AbortController()
  const first = await get(base, c.signal)
  const one = first.body!.getReader()
  assert.equal(Buffer.from((await one.read()).value!).toString(), 'abc')
  const [second, third] = await Promise.all([get(base, signal()), get(base, signal(), 'bytes=3-5')])
  c.abort()
  await assert.rejects(one.read(), /abort/i)
  assert.equal(await second.text(), 'abcdef')
  assert.equal(await third.text(), 'abcbytes=3-5')
  assert.equal(calls, 2)
  await (await get(base, signal())).arrayBuffer()
  assert.equal(calls, 3)
})
test('测速复用清单，解析多码率、时长和网速，并拒绝伪视频', async () => {
  let calls = 0
  const root = 'https://measure.invalid/main.m3u8'
  const read = async (url: string) => {
    calls++
    return new Response(
      url === root
        ? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=1280x720\n./low.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\nhigh.m3u8'
        : url.endsWith('.m3u8')
          ? '#EXTM3U\n#EXT-X-TARGETDURATION:8\n#EXTINF:8,\n./0.ts\n#EXT-X-ENDLIST'
          : Buffer.alloc(18400),
    )
  }
  const r = await measure(root, signal(), { fetch: read })
  assert.equal(r.height, 1080)
  assert.equal(r.seconds, 8)
  assert.ok(r.ok && r.speed)
  assert.equal((await measure(root, signal(), { fetch: read })).ok, true)
  assert.equal(calls, 3)
  assert.match(await warmed(root, false)!.text(), /high/)
  const bad = await measure('https://measure.invalid/ad.mp4', signal(), {
    fetch: async () => new Response('<html>广告'),
  })
  assert.equal(bad.ok, false)
})
test('卡顿降速默认关闭，开启后只在卡顿时限制下载，恢复后仍遵守手动限速', () => {
  let level = 2
  const scheduler = new Bandwidth(() => level)
  assert.equal(scheduler.settings.playbackFirst, false)
  assert.equal(scheduler.rate, Infinity)
  assert.equal(scheduler.concurrent, 48)
  scheduler.settings.playbackFirst = true
  assert.equal(scheduler.status().autoLimited, true)
  assert.equal(scheduler.rate, 384)
  assert.equal(scheduler.concurrent, 1)
  level = 1
  assert.equal(scheduler.status().rateKB, 0)
  assert.equal(scheduler.status().autoLimited, false)
  assert.equal(scheduler.concurrent, 48)
  scheduler.settings.limitKB = 10240
  level = 2
  assert.equal(scheduler.rate, 384)
  level = 1
  assert.equal(scheduler.rate, 10240)
  assert.equal(scheduler.concurrent, 40)
  level = 2
  scheduler.settings.limitKB = 90
  assert.equal(scheduler.rate, 90)
  assert.equal(scheduler.status().autoLimited, false)
})
test('多台设备卡顿时，最后一台恢复、暂停或退出才解除下载限制，失联会话会过期', (t) => {
  const scheduler = new Bandwidth()
  scheduler.settings.playbackFirst = true
  t.after(() => {
    session('a', {}, true)
    session('b', {}, true)
  })
  session('a', { ip: 'a', state: '缓冲中' })
  session('b', { ip: 'b', state: '缓冲中' })
  assert.equal(pressure(Date.now() + 8000), 2)
  assert.equal(pressure(Date.now() + 41000), 0)
  session('a', { state: '播放中' })
  assert.equal(scheduler.rate, 384)
  session('b', { state: '播放中' })
  assert.equal(scheduler.rate, Infinity)
  session('a', { state: '缓冲中' })
  session('a', { state: '已暂停' })
  assert.equal(scheduler.rate, Infinity)
  session('b', { state: '缓冲中' })
  session('b', {}, true)
  assert.equal(scheduler.rate, Infinity)
})
test('下载时段支持跨夜，卡顿时收紧并发，任务和全局限速均生效', async () => {
  const config = settingsFor({ ...defaults, night: true, startHour: 23, endHour: 7, limitKB: 90 })
  assert.equal(allowedTime(config, 23), true)
  assert.equal(allowedTime(config, 0), true)
  assert.equal(allowedTime(config, 7), false)
  assert.equal(allowedTime(config, 20), false)
  assert.throws(() => settingsFor({ ...config, limitKB: -1 }))
  assert.throws(() => settingsFor({ ...config, startHour: 7 }))
  const scheduler = new Bandwidth(() => 2)
  scheduler.settings.playbackFirst = true
  let active = 0,
    max = 0
  await Promise.all(
    [1, 2, 3].map(() =>
      scheduler.run(base, signal(), async () => {
        max = Math.max(max, ++active)
        await wait(10)
        active--
      }),
    ),
  )
  assert.equal(max, 1)
  scheduler.settings = config
  scheduler.setJob('one', 20)
  const start = performance.now()
  await scheduler.pace('one', 4096, signal())
  assert.ok(performance.now() - start >= 180)
  assert.equal(scheduler.rate, 90)
  const c = new AbortController()
  const pending = scheduler.pace('one', 3 * 1024 * 1024, c.signal)
  c.abort()
  await assert.rejects(pending, /abort/i)
})
test('智能缓冲根据速率与压力变化，快速、固定和大缓冲有界', () => {
  const regular = bufferTarget(1, defaultBuffer)
  assert.ok(bufferTarget(1.5, defaultBuffer).seconds > regular.seconds)
  assert.ok(bufferTarget(1, defaultBuffer, 2).seconds > regular.seconds)
  assert.ok(bufferTarget(1, { ...defaultBuffer, mode: 'fast' }).seconds < regular.seconds)
  assert.equal(bufferTarget(1, { mode: 'custom', seconds: 72 }).seconds, 72)
  assert.equal(bufferTarget(1, { mode: 'large', seconds: 70 }).ahead, 8)
})

test('客户端等待上游响应时可单独退出，其他设备继续拿到整段数据', async () => {
  let calls = 0
  let complete!: () => void
  const waitForServer = new Promise<void>((ok) => (complete = ok))
  const get = shareMedia(async (_url, s) => {
    calls++
    await waitForServer
    s.throwIfAborted()
    return new Response('ok')
  })
  const c = new AbortController()
  const first = get(base, c.signal)
  const other = get(base, signal())
  c.abort()
  try {
    await assert.rejects(
      Promise.race([
        first,
        wait(100).then(() => {
          throw Error('too late')
        }),
      ]),
      /abort/i,
    )
  } finally {
    complete()
  }
  assert.equal(await (await other).text(), 'ok')
  assert.equal(calls, 1)
})

test('批量点播导入限制总请求和同站并发，播放或卡顿时自动收紧，失败后释放槽位', async () => {
  const queue = new PageScheduler()
  for (const [pressure, max] of [
    [0, 6],
    [1, 2],
    [2, 1],
  ]) {
    let active = 0,
      peak = 0,
      hostPeak = 0
    const byHost = new Map<string, number>()
    const work = Array.from({ length: 21 }, (_, i) => {
      const host = 'https://source' + Math.floor(i / 5) + '.invalid/'
      return queue.run(
        host,
        () => pressure,
        async () => {
          const n = (byHost.get(host) || 0) + 1
          byHost.set(host, n)
          hostPeak = Math.max(hostPeak, n)
          peak = Math.max(peak, ++active)
          await wait(8)
          active--
          byHost.set(host, byHost.get(host)! - 1)
          if (i === 1) throw Error('HTTP 429')
        },
      )
    })
    const results = await Promise.allSettled(work)
    assert.equal(results.filter((r) => r.status === 'rejected').length, 1)
    assert.equal(peak, max)
    assert.ok(hostPeak <= 2)
  }
})

test('点播慢清单和首片获得独立加载时间，持续进展也有等待上限', () => {
  assert.ok(vodWaitMs('start', 10000, 10000, 'possible') > 0)
  assert.ok(vodWaitMs('start', 26000, 16000, 'possible') > 0)
  assert.equal(vodWaitMs('start', 26000, 26000, 'possible'), 0)
  assert.equal(vodWaitMs('start', 60000, 100, 'none'), 0)
  assert.ok(vodWaitMs('seek', 13000, 13000, 'possible') > 0)
})

test('点播缓冲有进展时保留当前源，确认备用可用后才缩短等待', () => {
  assert.ok(vodWaitMs('stall', 12000, 3000, 'ready') > 0)
  assert.equal(vodWaitMs('stall', 12000, 12000, 'ready'), 0)
  assert.ok(vodWaitMs('stall', 12000, 12000, 'possible') > 0)
  assert.ok(vodWaitMs('stall', 18000, 18000, 'none') > 0)
  assert.equal(vodWaitMs('stall', 60000, 100, 'ready'), 0)
})
