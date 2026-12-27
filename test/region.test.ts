import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomInt } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import net from 'node:net'
import express from 'express'
import { Response } from 'undici'
import { regionNotice, regionPage } from '../src/region.ts'
import { openEgress, withMedia } from '../src/egress.ts'
import type { EvidencePage, ExitPage } from '../src/shared/egress.ts'
import { listenOnLoopback } from './helpers/listen.ts'

test('识别地区说明，拒绝仅有 404、国家回显、脚本或超出检查上限的提示', async () => {
  assert.ok(regionNotice('请使用中国大陆网络访问，海外无法访问'))
  assert.ok(regionNotice('<p>请使用<b>国内</b>网络访问此页面。</p>'))
  assert.ok(regionNotice('This content is not available in your region'))
  assert.ok(regionNotice('{"error":"当前地区暂不支持播放"}'))
  assert.ok(regionNotice('您所在的国家或地区暂不可用'))
  assert.ok(regionNotice('{"geo_blocked":true}'))
  for (const s of [
    '404 Not Found',
    '{"geo_blocked":false}',
    'DEBUG country 5 name 日本',
    '<script>geo-blocked</script>',
    'IP 访问过于频繁',
  ])
    assert.equal(regionNotice(s), false)
  assert.equal(await regionPage(new Response('a'.repeat(17000) + '海外无法访问')), false)
})

test('地区 404 只重试一次，按域名跨池记忆，重启保留、反例撤销、普通拒绝不误判', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tvhub-region-'))
  const path = join(root, 'egress.db')
  const first = randomInt(35000, 45000),
    split = first + 256
  const calls: string[] = []
  let restricted = '直连'
  const upstream = await listenOnLoopback((req, res) => {
    const route = req.socket.remotePort! < split ? '直连' : '代理'
    calls.push(route)
    const p = req.url!
    if (p.startsWith('/gone')) return res.writeHead(404).end('404 Not Found')
    if (p.startsWith('/plain') && route === '直连') return res.writeHead(403).end('denied')
    if (p.startsWith('/plain') || p.startsWith('/success')) return res.end('ok')
    if (p.startsWith('/denied') || route === restricted)
      return res
        .writeHead(p.startsWith('/page') ? 200 : 404, { 'content-type': 'text/html' })
        .end('<p>当前地区无法播放</p> secret')
    if (p.startsWith('/empty')) return res.end()
    res.end('media')
  })
  const addr = upstream.address()
  assert.ok(addr && typeof addr !== 'string')
  const connect = net.connect
  const original = process.env
  process.env = {
    ...original,
    TVHUB_MEDIA_PORT_RANGES: first + '-' + (split - 1) + ',' + split + '-' + (split + 255),
    TVHUB_OUTBOUND_PORT_RANGE: '',
    TVHUB_OFFLINE: '0',
  }
  const start = async () => {
    const app = express()
    const recorder = openEgress(app, path)
    const server = await listenOnLoopback(app)
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const base = 'http://127.0.0.1:' + address.port + '/api/admin/egress'
    return {
      close() {
        server.close()
        recorder.close()
      },
      sources: async (query = ''): Promise<EvidencePage> => (await fetch(base + '/sources?' + query)).json(),
      history: async (): Promise<ExitPage> => (await fetch(base)).json(),
    }
  }
  const legacy = new DatabaseSync(path)
  legacy.exec(
    'CREATE TABLE egress(id TEXT PRIMARY KEY,kind TEXT,name TEXT,line TEXT,route TEXT,reason TEXT,error TEXT,start INTEGER,updated INTEGER,requests INTEGER,bytes INTEGER,port INTEGER)',
  )
  legacy
    .prepare("INSERT INTO egress VALUES ('old','点播','旧影片','高清','primary','首选出口','',?,?,1,100,0)")
    .run(Date.now(), Date.now())
  legacy.close()
  let api = await start()
  t.after(() => {
    process.env = original
    api.close()
    upstream.closeAllConnections()
    upstream.close()
    rmSync(root, { recursive: true, force: true })
  })
  t.mock.method(net, 'connect', (opts: net.TcpNetConnectOpts) => {
    if (opts.host === '127.0.0.1') return connect(opts)
    assert.match(opts.host!, /\.test$/)
    return connect({ ...opts, host: '127.0.0.1', port: addr.port })
  })
  const { remotePool } = await import('../src/network.ts')
  const vod = remotePool(2, 'vod'),
    pool = remotePool(2),
    check = remotePool(2, 'direct-check')
  const play = async (host: string, part: string, get = vod, name = '春日') =>
    withMedia({ name, line: '高清', kind: '点播' }, async () =>
      (await get('http://' + host + '.test/' + part + '?token=secret', AbortSignal.timeout(4000))).text(),
    )
  await assert.rejects(play('ordinary', 'gone'), /HTTP 404/)
  assert.deepEqual(calls.splice(0), ['直连'])
  assert.equal(await play('movie', 'index'), 'media')
  assert.deepEqual(calls.splice(0), ['直连', '代理'])
  assert.equal(await play('movie', 'next', pool, '秋季'), 'media')
  assert.deepEqual(calls.splice(0), ['代理'])
  assert.equal((await api.sources('category=proxy')).rows[0]?.name, '秋季')
  assert.equal((await api.sources('category=restricted')).total, 1)
  await assert.rejects(play('movie', 'index', check, '国内检测'), /地区限制/)
  assert.deepEqual(calls.splice(0), ['直连'])
  assert.equal(await play('live', 'success', check, 'CCTV-3'), 'ok')
  assert.deepEqual(calls.splice(0), ['直连'])
  const direct = await api.sources('category=direct&q=cctv')
  assert.equal(direct.total, 1)
  assert.equal(direct.rows[0].category, 'direct')
  assert.equal(direct.rows[0].preferred, undefined)
  const found = await api.sources('category=fallback&q=movie')
  assert.equal(found.total, 1)
  assert.equal(found.rows[0].name, '春日')
  assert.equal(found.rows[0].preferred, 'fallback')
  assert.doesNotMatch(JSON.stringify(found), /secret|token|index/)
  assert.ok((await api.history()).rows.some((r) => r.error === 'HTTP 404 · 地区限制'))
  api.close()
  api = await start()
  assert.ok((await api.history()).rows.some((r) => r.name === '旧影片'))
  assert.equal((await api.sources('category=direct')).total, 1)
  assert.equal(await play('movie', 'reopened'), 'media')
  assert.deepEqual(calls.splice(0), ['代理'])
  restricted = '代理'
  assert.equal(await play('movie', 'page'), 'media')
  assert.deepEqual(calls.splice(0), ['代理', '直连'])
  assert.equal((await api.sources('category=primary')).total, 1)
  assert.equal(await play('other', 'plain'), 'ok')
  assert.equal((await api.sources('category=proxy&q=other')).total, 1)
  assert.equal(await play('other', 'success'), 'ok')
  assert.equal((await api.sources('category=both')).total, 1)
  await assert.rejects(play('blocked', 'denied', pool), /地区限制/)
  restricted = '直连'
  assert.equal(await play('empty', 'empty', pool), '')
  calls.length = 0
  assert.equal(await play('empty', 'empty', pool), '')
  assert.deepEqual(calls.splice(0), ['直连', '代理'])
  const report = await api.sources()
  assert.deepEqual(report.counts, { direct: 1, proxy: 1, primary: 1, fallback: 0, both: 1, unknown: 3 })
  assert.equal(report.rows.find((r) => r.host === 'blocked.test')?.category, 'unknown')
  assert.equal(report.rows.find((r) => r.host === 'empty.test')?.preferred, undefined)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 86400001 })
  assert.equal((await api.sources()).total, 0)
})
