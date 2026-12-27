import { test } from 'node:test'
import assert from 'node:assert/strict'
import { allowedDnsAddress, checkUrl, createIpBlocklist, publicAnswers } from '../src/network.ts'
import { addSource, catalog, openLibrary, resolveStream, scheduleChecks, status } from '../src/library.ts'
import { applyMaintenance } from '../src/maintenance.ts'
import { mediaInfo } from '../src/playback-api.ts'

const ip = '139.213.240.6'
const blocked = 'http://' + ip + ':4203/rtp/239.0.3.21:5670'
const other = 'http://139.213.240.60:4203/live.m3u8'

test('追加黑名单保留默认 IP，合并重复地址并拒绝网段', () => {
  assert.deepEqual(createIpBlocklist(), new Set([ip]))
  assert.deepEqual(
    createIpBlocklist(' 8.8.8.8, ::ffff:8.8.8.8, 2001:db8::1'),
    new Set([ip, '8.8.8.8', '2001:db8::1']),
  )
  assert.throws(() => createIpBlocklist('139.213.240.0/24'), /TVHUB_BLOCKED_IPS/)
})

test('IP 黑名单覆盖所有端口、跳转和 IPv4 映射地址，保留相邻 IP 与同名路径', () => {
  for (const url of [
    blocked,
    'https://' + ip + ':4204/',
    '//[::ffff:' + ip + ']/a',
    'http://139.213.240.6./',
  ])
    assert.throws(() => checkUrl(url, 'https://example.org/'), /IP 黑名单/)
  for (const url of [other, 'https://example.org/' + ip, 'https://139.213.240.6.example.org/'])
    assert.equal(checkUrl(url), url)
})

test('系统和备用 DNS 只剔除黑名单地址，保留同域名的其他公网地址', () => {
  for (const trust of [false, true]) {
    assert.equal(allowedDnsAddress(ip, trust), false)
    assert.equal(allowedDnsAddress('::ffff:8bd5:f006', trust), false)
    assert.equal(allowedDnsAddress('139.213.240.7', trust), true)
  }
  const records = [ip, '139.213.240.7'].map((data) => ({ type: 1, data, TTL: 60 }))
  assert.deepEqual(publicAnswers(records), [records[1]])
})

test('同一订阅只跳过黑名单线路，已有记录、手动检测与再次同步遵循相同限制', async (t) => {
  const db = openLibrary(':memory:', { defaults: false })
  t.after(() => db.close())
  const id = addSource('直播', 'list', 'https://example.org/list')
  const insert = db.prepare('INSERT INTO streams(url) VALUES(?)')
  for (const url of [blocked, other, new URL('https://[::ffff:' + ip + ']/a').href, 'https://' + ip + '/b']) {
    const stream = insert.run(url).lastInsertRowid
    db.prepare("INSERT INTO entries VALUES(?,?,'CCTV-1','央视','')").run(id, stream)
  }
  const verify = () => {
    assert.deepEqual(
      catalog().map((row) => row.id),
      [2],
    )
    assert.equal(resolveStream(1), undefined)
    assert.equal(mediaInfo('/media/1.m3u8'), undefined)
    assert.equal(resolveStream(2), other)
    assert.equal(mediaInfo('/media/2.m3u8')?.url, other)
    scheduleChecks(true, 1)
    assert.equal(status().pending, 0)
  }
  verify()
  const data = Buffer.from('CCTV-1,' + blocked + '\nCCTV-1,' + other)
  await applyMaintenance(db, { action: 'live', id, data, group: '央视', guide: false })
  verify()
})
