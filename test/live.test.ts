import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseList, parseGuide, normalize } from '../src/parse.ts'
import { domesticChannel } from '../src/health.ts'
import { listenOnLoopback } from './helpers/listen.ts'
import express from 'express'
import { Response } from 'undici'
import { allowedDnsAddress, checkUrl, publicAnswers } from '../src/network.ts'
import { advanced, windowState, rewrite, installMedia } from '../src/media.ts'

test('M3U 合并同 URL，归一频道，识别相对地址', () => {
  const rows = parseList(
    [
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="c1" group-title="央视",CCTV1综合高清',
      '../one.m3u8',
      '#EXTINF:-1,CCTV-1 HD (1080p)',
      'https://example.org/one.m3u8',
      '#EXTINF:-1,浙江卫视',
      'https://example.org/zj.m3u8',
    ].join('\n'),
    'https://example.org/list/all.m3u',
  )
  assert.equal(rows.length, 2)
  assert.equal(rows[0].name, 'CCTV-1')
  assert.equal(rows[1].group, '卫视')
  assert.equal(normalize('CCTV5+'), 'CCTV-5+')
  assert.equal(normalize('央视综合'), 'CCTV-1')
})
test('国内检测按频道、分组、订阅或入口域名识别，保留境外和未知线路的备用出口', () => {
  const match = (name: string, category = '其他', line = '综合直播', host = 'media.test') =>
    domesticChannel({ name, category, line, url: 'https://' + host + '/video.cn?from=国内' })
  for (const name of ['CCTV-13', '浙江卫视', '泰州新闻综合', '江苏影视', '公共新闻频道', '南京十八频道'])
    assert.ok(match(name), name)
  assert.ok(match('综合', '地方'))
  assert.ok(match('体育', '其他', 'Guovin · 国内 IPv4'))
  assert.ok(match('Live', '其他', '直播', 'live.example.cn'))
  assert.ok(!match('Science', '国际'))
  assert.ok(!match('凤凰卫视', '卫视'))
  assert.ok(!match('翡翠台', '地方'))
  assert.ok(!match('香港新闻频道', '地方'))
  assert.ok(!match('News', '其他', '直播', 'live.cn.example.org'))
  assert.ok(!match('中文电影'))
})

test('TXT 导入，仅解析 HTTP(S)，拒绝空列表及单路播放清单', () => {
  const rows = parseList('电视,#genre#\n浙江卫视,https://example.org/1.m3u8\ntest,udp://example.org:5000')
  assert.equal(rows.length, 1)
  assert.throws(() => parseList('<html>Forbidden</html>'))
  assert.throws(() => parseList('#EXTM3U\n#EXT-X-TARGETDURATION:5'))
})
test('XMLTV 通过名称和 ID 匹配并处理时区及 CDATA', () => {
  const xml =
    '<tv><channel id="1"><display-name>CCTV1</display-name></channel><programme channel="1" start="20261225190000 +0800" stop="20261225113000 +0000"><title><![CDATA[新闻联播]]></title></programme></tv>'
  const [p] = parseGuide(xml)
  assert.equal(p.name, 'CCTV-1')
  assert.equal(p.title, '新闻联播')
  assert.equal(p.end - p.start, 1800000)
})
test('内网、回环、非 HTTP 协议不能作为远程媒体来源', () => {
  for (const url of [
    'http://127.0.0.1',
    'http://[::1]',
    'http://[::ffff:10.0.0.1]',
    'http://169.254.169.254',
    'http://192.168.1.1',
    'file:///tmp',
    'ftp://example.org',
  ])
    assert.throws(() => checkUrl(url))
})
test('可信隧道仅接受指定网段的 DNS 结果，不允许直接访问保留地址', () => {
  assert.equal(allowedDnsAddress('198.18.0.223', false), false)
  assert.equal(allowedDnsAddress('198.18.0.223', true), true)
  assert.throws(() => checkUrl('https://198.18.0.223/'))
  for (const ip of ['127.0.0.1', '192.168.1.1', '169.254.169.254', '198.19.0.1', '::1', '::ffff:10.0.0.1'])
    assert.equal(allowedDnsAddress(ip, true), false)
})
test('备用解析仅采用公网 IPv4 的 A 记录', () => {
  const records = ['127.0.0.1', '::1', '198.18.0.2', '192.168.0.1', 'invalid', '1.1.1.1'].map((data) => ({
    type: 1,
    data,
    TTL: 60,
  }))
  assert.deepEqual(publicAnswers([...records, { type: 5, data: '8.8.8.8', TTL: 60 }]), [records.at(-1)])
})
test('按本地清单的字节数处理 Infuse 范围请求，分片保留扩展名和范围', async (t) => {
  const app = express()
  const ranges: (string | undefined)[] = []
  const src = 'https://example.org/list.m3u8'
  installMedia(
    app,
    () => undefined,
    () => src,
    undefined,
    async (url, _signal, range) => {
      ranges.push(range)
      const r =
        url === src
          ? new Response('#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,片段\nfirst.ts')
          : new Response('ok', { status: 206 })
      return Object.defineProperty(r, 'url', { value: url })
    },
  )
  const server = await listenOnLoopback(app)
  t.after(() => {
    server.close()
  })
  const addr = server.address()
  assert(addr && typeof addr !== 'string')
  const path = '/media/v1-0-0.m3u8'
  const get = (range: string, p = path) =>
    fetch('http://127.0.0.1:' + addr.port + p, { headers: range ? { range } : {} })
  const body = await (await get('')).text()
  const size = Buffer.byteLength(body)
  const r = await get('bytes=0-')
  assert.equal(r.status, 206)
  assert.equal(r.headers.get('content-range'), `bytes 0-${size - 1}/${size}`)
  assert.equal(await r.text(), body)
  assert.equal(await (await get('bytes=0-1')).text(), '#E')
  assert.equal((await get('bytes=' + size + '-')).status, 416)
  const part = body.split('\n').at(-1)!
  assert.match(part, /^\/media\/.+\.ts$/)
  const ts = await get('bytes=1-2', part)
  assert.equal(ts.headers.get('content-type'), 'video/mp2t')
  assert.equal(await ts.text(), 'ok')
  assert.deepEqual(ranges, [undefined, undefined, undefined, undefined, 'bytes=1-2'])
})
test('主清单和分片均只使用本地代理路径', () => {
  const base = 'https://example.org/hls/master.m3u8'
  const urls: string[] = []
  const link = (url: string, manifest: boolean) => {
    urls.push(url)
    return manifest ? '/list' : '/part'
  }
  const master = rewrite(
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nhi/index.m3u8',
    base,
    link,
  )
  assert.match(master, /URI="\/list"/)
  assert.equal(urls[1], 'https://example.org/hls/hi/index.m3u8')
  const child = rewrite(
    '#EXTM3U\n#EXT-X-TARGETDURATION:8\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:8,\n../a.ts',
    base,
    link,
  )
  assert.match(child, /URI="\/part"/)
  assert.equal(urls[3], 'https://example.org/a.ts')
  assert.throws(() => rewrite('#EXTM3U\n#EXT-X-TARGETDURATION:8\nhttp://127.0.0.1/test', base, link))
})
test('停更、已结束或过期的播放清单不能通过检测', () => {
  const text = '#EXTM3U\n#EXT-X-TARGETDURATION:8\n#EXT-X-MEDIA-SEQUENCE:100\n#EXTINF:8,\npart.ts'
  const a = windowState(text)
  assert(!advanced(a, a))
  assert(advanced(a, windowState(text.replace('100', '101'))))
  assert.throws(() => windowState(text + '\n#EXT-X-ENDLIST'))
  assert.throws(() => windowState(text + '\n#EXT-X-PROGRAM-DATE-TIME:2020-01-01T00:00:00Z'))
})

test('直播订阅先并行选择，再固定时间线，上游错误时自动恢复到有效线路', async (t) => {
  const app = express()
  const routes = ['https://fast.invalid/list.m3u8', 'https://slow.invalid/list.m3u8']
  const calls: string[] = []
  let invalid = false
  installMedia(
    app,
    () => undefined,
    () => undefined,
    () => routes,
    async (url) => {
      calls.push(url)
      if (invalid && url === routes[0]) throw Error('HTTP 503')
      if (url === routes[1]) await new Promise((resolve) => setTimeout(resolve, 25))
      return Object.defineProperty(
        new Response('#EXTM3U\n#EXT-X-TARGETDURATION:8\n#EXTINF:8,\nfilm.ts\n'),
        'url',
        { value: url },
      )
    },
  )
  const server = await listenOnLoopback(app)
  t.after(() => {
    server.close()
  })
  const addr = server.address()
  assert(addr && typeof addr !== 'string')
  const url = 'http://127.0.0.1:' + addr.port + '/live/channel.m3u8'
  const first = await (await fetch(url)).text()
  assert.match(first, /\/media\//)
  assert.deepEqual(calls, routes)
  const second = await (await fetch(url)).text()
  assert.equal(second, first)
  assert.deepEqual(calls, [...routes, routes[0]])
  invalid = true
  const third = await (await fetch(url)).text()
  assert.notEqual(third, first)
  assert.match(third, /\/media\//)
  assert.deepEqual(calls.slice(-2), routes)
  const fourth = await (await fetch(url)).text()
  assert.equal(third, fourth)
  assert.equal(calls.at(-1), routes[1])
})
